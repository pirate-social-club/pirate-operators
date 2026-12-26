import groovy.json.JsonSlurper

plugins {
    alias(libs.plugins.application)
    alias(libs.plugins.kotlin)
    alias(libs.plugins.compose)
}

// Signing is opt-in. An incomplete environment must never silently produce an unsigned build.
val signingInputs = listOf("STORE_FILE", "STORE_PASSWORD", "KEY_ALIAS", "KEY_PASSWORD", "STORE_TYPE")
    .associateWith { providers.environmentVariable("PIRATE_SIGNING_$it").orNull }

android {
    namespace = "club.pirate.community.listener"
    compileSdk = 36
    providers.environmentVariable("PIRATE_ANDROID_BUILD_TOOLS").orNull?.let { buildToolsVersion = it }
    defaultConfig {
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        applicationId = "{{PIRATE_ANDROID_APPLICATION_ID}}"
        minSdk = 26
        targetSdk = 36
        versionCode = {{PIRATE_ANDROID_VERSION_CODE}}
        versionName = "{{PIRATE_ANDROID_VERSION_NAME}}"
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
    val releaseBuild = buildTypes.getByName("release")
    releaseBuild.isDebuggable = false
    releaseBuild.isMinifyEnabled = false
    if (signingInputs.values.any { it != null }) {
        fun required(name: String) = signingInputs[name]?.takeIf { it.isNotBlank() }
            ?: throw GradleException("Missing or empty PIRATE_SIGNING_$name")

        val type = signingInputs["STORE_TYPE"] ?: "PKCS12"
        require(type == "PKCS12" || type == "JKS") { "PIRATE_SIGNING_STORE_TYPE must be PKCS12 or JKS" }
        val store = File(required("STORE_FILE"))
        val scaffold = rootProject.projectDir.parentFile.canonicalFile.toPath()
        require(store.isAbsolute && store.isFile && store.canRead()) {
            "PIRATE_SIGNING_STORE_FILE must be an absolute path to a readable file"
        }
        val resolved = store.toPath().toRealPath()
        require(!store.toPath().normalize().startsWith(scaffold) && !resolved.startsWith(scaffold)) {
            "Keep the signing store outside the entire generated scaffold"
        }
        val config = JsonSlurper().parse(file("src/main/assets/community-app-config.json")) as Map<*, *>
        require(config["features"] == mapOf("songsListener" to true) && "mobileAuth" !in config) {
            "Sign-in and Study are debug-only. Generate a signed-out release input."
        }
        releaseBuild.signingConfig = signingConfigs.create("upload") {
            storeFile = resolved.toFile()
            storeType = type
            storePassword = required("STORE_PASSWORD")
            keyAlias = required("KEY_ALIAS")
            keyPassword = required("KEY_PASSWORD")
            enableV2Signing = true
            enableV3Signing = true
        }
    }
    testOptions {
        unitTests.isIncludeAndroidResources = true
        unitTests.all {
            it.systemProperty("robolectric.dependency.repo.url", "https://repo.maven.apache.org/maven2")
            it.maxHeapSize = "2g"
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}
kotlin { jvmToolchain(17) }

tasks.matching { it.name.contains("Release") }.configureEach {
    doFirst {
        val config = JsonSlurper().parse(file("src/main/assets/community-app-config.json")) as Map<*, *>
        require(config["features"] == mapOf("songsListener" to true) && "mobileAuth" !in config) {
            "Sign-in and Study are debug-only. Generate a signed-out release input."
        }
    }
}

dependencies {
    implementation(platform(libs.compose.bom))
    implementation(libs.material)
    implementation(libs.icons)
    implementation(libs.activity)
    implementation(libs.viewmodel)
    implementation(libs.media.player)
    implementation(libs.media.session)
    implementation(libs.media.http)
    implementation(libs.okhttp)
    implementation(libs.coroutines)
    implementation(libs.json)
    debugImplementation(libs.browser)
    testImplementation(libs.junit)
    testDebugImplementation(platform(libs.compose.bom))
    testDebugImplementation(libs.compose.test)
    testDebugImplementation(libs.test.core)
    testDebugImplementation(libs.test.junit)
    testDebugImplementation(libs.robolectric)
    androidTestImplementation(platform(libs.compose.bom))
    androidTestImplementation(libs.compose.test)
    // Compose pulls an older Espresso that calls InputManager.getInstance on Android 17.
    androidTestImplementation(libs.test.espresso)
    androidTestImplementation(libs.test.core)
    androidTestImplementation(libs.test.runner)
    androidTestImplementation(libs.test.junit)
    androidTestImplementation(libs.junit)
}
