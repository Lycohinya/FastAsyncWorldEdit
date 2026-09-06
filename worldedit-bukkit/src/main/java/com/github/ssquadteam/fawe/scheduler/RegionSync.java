package com.github.ssquadteam.fawe.scheduler;

import com.fastasyncworldedit.core.util.TaskManager;
import com.sk89q.worldedit.internal.util.LogManagerCompat;
import org.apache.logging.log4j.Logger;
import org.bukkit.Location;
import org.bukkit.World;
import org.bukkit.entity.Entity;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.Executor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Supplier;

/**
 * "Run this where the server allows it, and give me the result" - the one shape almost every FAWE call site needs when it has
 * to touch server state from a FAWE worker thread.
 *
 * <p>On a regionised server the work is routed to the thread owning the target location or entity. Everywhere else it goes
 * through {@link TaskManager}, which hands off to the main thread. Either way the caller blocks until the value is ready.</p>
 *
 * <p>This exists so the future-plus-scheduler-plus-join dance is written once rather than once per adapter. Do not call any
 * of these from a thread that already owns the target - the underlying scheduler detects that case and runs inline, but
 * blocking a region thread on unrelated work is still a good way to stall a region.</p>
 */
public final class RegionSync {

    private static final Logger LOGGER = LogManagerCompat.getLogger();

    //FAWE-Folia - a region hop must never block a FAWE worker forever. If the target region is not
    // ticking (a far, cold area during a large //paste, its short load ticket already expired) the
    // scheduled supplier never runs and future.join() would hang the edit until the player relogs.
    // Cap the wait, then fail loud with the offending location so the blocking read can be found.
    private static final long JOIN_TIMEOUT_SECONDS = Long.getLong("fawe.folia.regionSyncTimeoutSeconds", 20L);

    private RegionSync() {
    }

    /**
     * Compute a value on the thread allowed to touch the given block position.
     *
     * @param world    the world containing the position
     * @param x        block X
     * @param y        block Y
     * @param z        block Z
     * @param supplier the computation to run
     * @param <T>      the computed value type
     * @return the computed value
     */
    public static <T> T supply(World world, int x, int y, int z, Supplier<T> supplier) {
        if (!FaweScheduler.isFolia()) {
            return TaskManager.taskManager().sync(supplier);
        }
        return join(
                FaweScheduler.scheduler().supplyAtLocation(new Location(world, x, y, z), supplier),
                () -> world.getName() + " @ " + x + "," + y + "," + z + " (chunk " + (x >> 4) + "," + (z >> 4) + ")"
        );
    }

    /**
     * Compute a value on the thread allowed to touch the given location.
     *
     * @param location the location whose owner should run the computation
     * @param supplier the computation to run
     * @param <T>      the computed value type
     * @return the computed value
     */
    public static <T> T supply(Location location, Supplier<T> supplier) {
        if (!FaweScheduler.isFolia()) {
            return TaskManager.taskManager().sync(supplier);
        }
        return join(
                FaweScheduler.scheduler().supplyAtLocation(location, supplier),
                () -> location.getWorld().getName() + " @ " + location.getBlockX() + "," + location.getBlockY() + ","
                        + location.getBlockZ() + " (chunk " + (location.getBlockX() >> 4) + "," + (location.getBlockZ() >> 4) + ")"
        );
    }

    /**
     * Compute a value on the thread allowed to touch the given entity.
     *
     * @param entity   the entity whose owner should run the computation
     * @param supplier the computation to run
     * @param <T>      the computed value type
     * @return the computed value
     */
    public static <T> T supplyAtEntity(Entity entity, Supplier<T> supplier) {
        if (!FaweScheduler.isFolia()) {
            return TaskManager.taskManager().sync(supplier);
        }
        return join(
                FaweScheduler.scheduler().supplyAtEntity(entity, supplier),
                () -> "entity " + entity.getType() + " " + entity.getUniqueId()
        );
    }

    /**
     * Hand a task to the region owning the given block position, without waiting for it.
     *
     * <p>Off a regionised server this runs the task inline on the calling thread, exactly as the unpatched code did. On a
     * regionised server it is handed to the owning region instead - which may be a later tick, so only use this where the
     * caller does not depend on the work having finished.</p>
     *
     * @param world the world containing the position
     * @param x     block X
     * @param y     block Y
     * @param z     block Z
     * @param task  the task to run
     */
    public static void dispatch(World world, int x, int y, int z, Runnable task) {
        if (!FaweScheduler.isFolia()) {
            task.run();
            return;
        }
        FaweScheduler.scheduler().runAtLocation(new Location(world, x, y, z), task);
    }

    /**
     * Hand a task to the thread owning the given entity, without waiting for it.
     *
     * <p>Off a regionised server this runs inline, exactly as the unpatched code did. On a regionised server it runs inline
     * when the caller already owns the entity - which is the case inside that entity's own event handlers - and is handed to
     * the owning thread otherwise.</p>
     *
     * @param entity the entity that owns the task
     * @param task   the task to run
     */
    public static void dispatchAtEntity(Entity entity, Runnable task) {
        if (!FaweScheduler.isFolia()) {
            task.run();
            return;
        }
        FaweScheduler.scheduler().runAtEntity(entity, task);
    }

    /**
     * Hand a task to the region owning the given block position, falling back to a platform executor.
     *
     * <p>Same as {@link #dispatch(World, int, int, int, Runnable)}, except that off a regionised server the task goes to
     * {@code fallback} instead of running inline - for call sites whose unpatched form already dispatched somewhere
     * specific, such as the server's own tick executor.</p>
     *
     * @param world    the world containing the position
     * @param x        block X
     * @param y        block Y
     * @param z        block Z
     * @param fallback the executor to use off a regionised server
     * @param task     the task to run
     */
    public static void dispatch(World world, int x, int y, int z, Executor fallback, Runnable task) {
        if (!FaweScheduler.isFolia()) {
            fallback.execute(task);
            return;
        }
        FaweScheduler.scheduler().runAtLocation(new Location(world, x, y, z), task);
    }

    /**
     * Run a task on the thread allowed to touch the given location, and wait for it.
     *
     * @param location the location whose owner should run the task
     * @param task     the task to run
     */
    public static void run(Location location, Runnable task) {
        supply(location, () -> {
            task.run();
            return null;
        });
    }

    /**
     * Wait for {@code future}, unwrapping the {@link CompletionException} so callers see the exception their own supplier
     * threw rather than a scheduler-shaped wrapper.
     */
    private static <T> T join(CompletableFuture<T> future, Supplier<String> target) {
        try {
            return JOIN_TIMEOUT_SECONDS > 0
                    ? future.get(JOIN_TIMEOUT_SECONDS, TimeUnit.SECONDS)
                    : future.get();
        } catch (java.util.concurrent.ExecutionException e) {
            Throwable cause = e.getCause();
            if (cause instanceof RuntimeException runtimeException) {
                throw runtimeException;
            }
            if (cause instanceof Error error) {
                throw error;
            }
            throw new CompletionException(cause != null ? cause : e);
        } catch (TimeoutException e) {
            // The owning region never ran the task within the cap - almost always a far, cold area
            // whose region is not ticking. Fail this one read instead of hanging the whole edit; the
            // caller's chunk stays as it was (a partial repaint), which a relog still fixes.
            LOGGER.warn(
                    "[FAWE-Folia] region hop timed out after {}s waiting for {} - the owning region is not"
                            + " ticking. This chunk's post-edit work is skipped.",
                    JOIN_TIMEOUT_SECONDS,
                    target.get(),
                    new Throwable("region hop stack")
            );
            future.cancel(true);
            throw new RegionHopTimeoutException(target.get());
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new CompletionException(e);
        }
    }

    /**
     * Thrown by a {@link RegionSync} supply when the owning region did not run the task within the
     * timeout. A distinct type so callers / FAWE's exception handling can tell it apart from a real
     * error in the supplier.
     */
    public static final class RegionHopTimeoutException extends RuntimeException {

        RegionHopTimeoutException(String target) {
            super("Region hop to " + target + " timed out; owning region not ticking");
        }

    }

}
