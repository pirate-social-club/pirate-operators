import groovy.json.JsonSlurper

plugins {
    alias(libs.plugins.application)
    alias(libs.plugins.kotlin)
    alias(libs.plugins.compose)
}

val runtime = JsonSlurper().parse(file("src/main/assets/community-app-config.json")) as Map<*, *>
require(runtime["appIdentifier"] == "club.pirate.listener.demo")
require(runtime["canonicalOrigin"] == "https://demo.test")
require(runtime["features"] == mapOf("songsListener" to true) && "mobileAuth" !in runtime)
val previewVersion = runtime["version"] as Map<*, *>

androidComponents.beforeVariants(androidComponents.selector().withBuildType("release")) {
    it.enable = false
}

android {
    namespace = "club.pirate.community.listener"
    compileSdk = 36
    defaultConfig {
        applicationId = "club.pirate.listener.demo"
        minSdk = 26
        targetSdk = 36
        versionCode = previewVersion["code"] as Int
        versionName = previewVersion["name"] as String
    }
    buildFeatures {
        compose = true
        buildConfig = true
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
    testImplementation(libs.junit)
    testDebugImplementation(platform(libs.compose.bom))
    testDebugImplementation(libs.compose.test)
    testDebugImplementation(libs.test.core)
    testDebugImplementation(libs.test.junit)
    testDebugImplementation(libs.robolectric)
}
