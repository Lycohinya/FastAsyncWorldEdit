import io.papermc.paperweight.userdev.PaperweightUserDependenciesExtension

plugins {
    id("buildlogic.adapter")
}

// workaround LeafPile providing wrong snakeyaml version
configurations.named("testRuntimeClasspath") {
    exclude(group = "org.yaml", module = "snakeyaml")
}

dependencies {
    // https://artifactory.papermc.io/ui/native/universe/io/papermc/paper/dev-bundle/
    // Lycohinya: pinned to the Paper build Lecithin 26.3 is based on (Lecithin 26.3-86 = Paper 26.3 build 147,
    // ddb45eb). A floating "26.3.build.+" resolves to newer Paper whose NMS differs from Lecithin's
    // (build 169 links FluidState#is(Fluid), absent at runtime -> NoSuchMethodError in the block registry).
    // Bump this together with the Lecithin build that is deployed.
    the<PaperweightUserDependenciesExtension>().paperDevBundle("26.3.build.147-beta")
    testRuntimeOnly(libs.snakeyaml) {
        because("Keep adapter tests on Bukkit's SnakeYaml while excluding LeafPile's conflicting transitive version")
    }
}
