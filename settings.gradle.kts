import kotlin.system.exitProcess

pluginManagement {
    repositories {
        gradlePluginPortal()
        maven {
            name = "EngineHub Repository"
            url = uri("https://maven.enginehub.org/repo/")
        }
    }
}
plugins {
    id("org.gradle.toolchains.foojay-resolver-convention") version "1.0.0"
}
dependencyResolutionManagement {
    repositories {
        maven {
            name = "EngineHub Repository"
            url = uri("https://maven.enginehub.org/repo/")
            content {
                excludeGroup("net.kyori")
            }
        }
        // FAWE-Folia: paperweight resolves the adapters' yarn param mappings against this handler.
        // EngineHub's mirrors 404 for them, so a build with a cold cache cannot resolve adapter-1_21.
        maven {
            name = "FabricMC"
            url = uri("https://maven.fabricmc.net/")
            content {
                includeGroup("net.fabricmc")
            }
        }
        mavenCentral()
    }
}

if (!File("$rootDir/.git").exists()) {
    logger.lifecycle("""
    **************************************************************************************
    You need to fork and clone this repository! Don't download a .zip file.
    If you need assistance, consult the GitHub docs: https://docs.github.com/get-started/quickstart/fork-a-repo
    **************************************************************************************
    """.trimIndent()
    ).also { exitProcess(1) }
}

logger.lifecycle("""
*******************************************
 You are building FastAsyncWorldEdit!

 If you encounter trouble:
 1) Read COMPILING.adoc if you haven't yet
 2) Try running 'build' in a separate Gradle run
 3) Use gradlew and not gradle
 4) If you still need help, ask on Discord! https://discord.gg/intellectualsites

 Output files will be in [subproject]/build/libs
*******************************************
""")

rootProject.name = "FastAsyncWorldEdit"

includeBuild("build-logic")

include("worldedit-libs")

// Lycohinya fork: only build the adapters we deploy against (Paper/Lecithin 26.x).
// Legacy 1.21.x adapters are dropped here because their paperweight `remapMinecraft`
// step runs the pinned codebook-cli 1.0.14, whose bundled ASM cannot read the
// Java 25 toolchain's class files ("Unsupported class file major version 69").
// The 26.x adapters use the mache/runCodebook path and are unaffected.
listOf("26.1", "26.2", "26.3").forEach {
    include("worldedit-bukkit:adapters:adapter-$it")
}

listOf("bukkit", "core", "cli").forEach {
    include("worldedit-libs:$it")
    include("worldedit-$it")
}
include("worldedit-libs:core:ap")


// enableFeaturePreview("TYPESAFE_PROJECT_ACCESSORS")
