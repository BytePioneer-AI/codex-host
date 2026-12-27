import groovy.json.JsonSlurper
import javax.inject.Inject
import org.gradle.api.DefaultTask
import org.gradle.api.file.ConfigurableFileCollection
import org.gradle.api.file.DirectoryProperty
import org.gradle.api.file.FileSystemOperations
import org.gradle.api.provider.ListProperty
import org.gradle.api.tasks.Input
import org.gradle.api.tasks.InputFiles
import org.gradle.api.tasks.Internal
import org.gradle.api.tasks.OutputDirectory
import org.gradle.api.tasks.PathSensitive
import org.gradle.api.tasks.PathSensitivity
import org.gradle.api.tasks.TaskAction

plugins {
    id("com.android.application")
    kotlin("android")
    kotlin("plugin.serialization")
}

abstract class SyncBuiltinWebShellAssetsTask : DefaultTask() {
    @get:Internal
    abstract val sourceRootDir: DirectoryProperty

    @get:Input
    abstract val relativeAssetPaths: ListProperty<String>

    @get:InputFiles
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val sourceFiles: ConfigurableFileCollection

    @get:OutputDirectory
    abstract val outputDir: DirectoryProperty

    @get:Inject
    abstract val fs: FileSystemOperations

    @TaskAction
    fun syncAssets() {
        val root = sourceRootDir.get().asFile
        val resolved = relativeAssetPaths.get().map { root.resolve(it) }
        val missing = resolved.filterNot { it.isFile }
        check(missing.isEmpty()) {
            "Missing Relay v2 web-shell assets: ${missing.joinToString { it.path }}"
        }
        fs.sync {
            into(outputDir)
            into("webshell") {
                from(resolved)
            }
        }
    }
}

val releaseVersion = (JsonSlurper().parse(rootProject.file("../../package.json")) as Map<*, *>)["version"] as String
val (major, minor, patch) = releaseVersion.substringBefore('-').split('.').map(String::toInt)
require(major in 0..2099 && minor in 0..999 && patch in 0..999)

val relayWebShellSourceDir = rootProject.file("../../services/relay-v2/web-shell")
val builtinWebShellRelativePaths = listOf(
    "embedded/index.html",
    "sw.js",
    "assets/manifest.webmanifest",
    "assets/favicon.svg",
    "assets/favicon.ico",
    "assets/apple-touch-icon.png",
    "assets/icon-192.png",
    "assets/icon-512.png",
    "assets/cove-otter-day.webp",
    "assets/cove-otter-night.webp",
)

android {
    namespace = "ai.bytepioneer.codexhost.android"
    compileSdk = 35

    defaultConfig {
        applicationId = "ai.bytepioneer.codexhost.android"
        minSdk = 26
        targetSdk = 35
        versionCode = (major * 1_000_000 + minor * 1_000 + patch).coerceAtLeast(1)
        versionName = releaseVersion
    }

    val keystoreFilePath = System.getenv("ANDROID_KEYSTORE_FILE")?.takeIf { it.isNotBlank() }
    val keystorePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")?.takeIf { it.isNotBlank() }
    val keyAliasName = System.getenv("ANDROID_KEY_ALIAS")?.takeIf { it.isNotBlank() }
    val keyPasswordValue = System.getenv("ANDROID_KEY_PASSWORD")?.takeIf { it.isNotBlank() }
    val hasReleaseSigning =
        keystoreFilePath != null &&
            keystorePassword != null &&
            keyAliasName != null &&
            keyPasswordValue != null

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = file(keystoreFilePath!!)
                storePassword = keystorePassword
                keyAlias = keyAliasName
                keyPassword = keyPasswordValue
            }
        }
    }

    buildTypes {
        getByName("release") {
            isMinifyEnabled = false
            if (hasReleaseSigning) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

androidComponents {
    onVariants { variant ->
        val taskName = "sync${variant.name.replaceFirstChar { it.uppercase() }}BuiltinWebShellAssets"
        val taskProvider = tasks.register<SyncBuiltinWebShellAssetsTask>(taskName) {
            sourceRootDir.set(relayWebShellSourceDir)
            relativeAssetPaths.set(builtinWebShellRelativePaths)
            sourceFiles.from(builtinWebShellRelativePaths.map { relayWebShellSourceDir.resolve(it) })
        }
        variant.sources.assets?.addGeneratedSourceDirectory(
            taskProvider,
            SyncBuiltinWebShellAssetsTask::outputDir,
        )
    }
}

kotlin {
    jvmToolchain(17)
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("androidx.constraintlayout:constraintlayout:2.2.1")
    implementation("androidx.recyclerview:recyclerview:1.4.0")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")
    implementation("androidx.webkit:webkit:1.13.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.camera:camera-camera2:1.4.2")
    implementation("androidx.camera:camera-lifecycle:1.4.2")
    implementation("androidx.camera:camera-view:1.4.2")
    implementation("com.google.zxing:core:3.5.3")
    implementation("androidx.security:security-crypto:1.1.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.8.1")

    testImplementation("junit:junit:4.13.2")
    testImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
}
