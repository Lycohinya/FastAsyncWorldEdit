package com.github.ssquadteam.fawe.scheduler;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.Map;

/**
 * Paper's block-placement capture state ({@code captureBlockStates}, {@code captureTreeGeneration},
 * {@code capturedBlockStates}) for feature, structure and tree generation.
 *
 * <p>Paper keeps it on {@code ServerLevel}. Folia moves it to the per-region {@code RegionizedWorldData},
 * reached through {@code Level#getCurrentWorldData()}, and removes the {@code ServerLevel} fields - so the
 * adapters' direct field access throws {@link NoSuchFieldError} on a regionised server. The version adapters
 * compile against Paper's dev bundle, which has neither {@code getCurrentWorldData} nor
 * {@code RegionizedWorldData}, hence reflection.</p>
 *
 * <p>Only call these on the thread owning the generation target (the adapters run generation inside
 * {@link RegionSync#supply}): {@code getCurrentWorldData()} is null anywhere else.</p>
 */
public final class FoliaBlockCapture {

    private static volatile Accessors accessors;

    private FoliaBlockCapture() {
    }

    /**
     * Start capturing block placements in the current region of {@code level}.
     *
     * @param level the NMS level
     */
    public static void begin(Object level) {
        Object data = worldData(level);
        Accessors a = accessors;
        try {
            a.captureTreeGeneration.setBoolean(data, true);
            a.captureBlockStates.setBoolean(data, true);
        } catch (IllegalAccessException e) {
            throw new IllegalStateException(e);
        }
    }

    /**
     * The block states captured so far in the current region of {@code level}. Live map; copy before leaving
     * the owning thread.
     *
     * @param level the NMS level
     * @return the live capture map
     */
    public static Map<?, ?> captured(Object level) {
        Object data = worldData(level);
        try {
            return (Map<?, ?>) accessors.capturedBlockStates.get(data);
        } catch (IllegalAccessException e) {
            throw new IllegalStateException(e);
        }
    }

    /**
     * Stop capturing and drop what was captured in the current region of {@code level}.
     *
     * @param level the NMS level
     */
    public static void end(Object level) {
        Object data = worldData(level);
        Accessors a = accessors;
        try {
            a.captureBlockStates.setBoolean(data, false);
            a.captureTreeGeneration.setBoolean(data, false);
            ((Map<?, ?>) a.capturedBlockStates.get(data)).clear();
        } catch (IllegalAccessException e) {
            throw new IllegalStateException(e);
        }
    }

    private static Object worldData(Object level) {
        Accessors a = accessors;
        if (a == null) {
            a = accessors = Accessors.resolve(level.getClass());
        }
        Object data;
        try {
            data = a.getCurrentWorldData.invoke(level);
        } catch (ReflectiveOperationException e) {
            throw new IllegalStateException("Level#getCurrentWorldData failed", e);
        }
        if (data == null) {
            throw new IllegalStateException("Block capture used off the region thread owning the target");
        }
        return data;
    }

    private record Accessors(
            Method getCurrentWorldData,
            Field captureBlockStates,
            Field captureTreeGeneration,
            Field capturedBlockStates
    ) {

        static Accessors resolve(Class<?> levelClass) {
            try {
                Method getCurrentWorldData = levelClass.getMethod("getCurrentWorldData");
                Class<?> data = getCurrentWorldData.getReturnType();
                return new Accessors(
                        getCurrentWorldData,
                        data.getField("captureBlockStates"),
                        data.getField("captureTreeGeneration"),
                        data.getField("capturedBlockStates")
                );
            } catch (ReflectiveOperationException e) {
                throw new IllegalStateException("Folia block-capture state not found on " + levelClass.getName(), e);
            }
        }

    }

}
