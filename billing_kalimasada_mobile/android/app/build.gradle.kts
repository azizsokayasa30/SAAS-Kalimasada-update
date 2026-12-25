import java.util.Properties
import java.io.FileInputStream

plugins {
    id("com.android.application")
    id("kotlin-android")
    id("dev.flutter.flutter-gradle-plugin")
}

val keystorePropertiesFile = rootProject.file("key.properties")
val keystoreProperties = Properties()
if (keystorePropertiesFile.exists()) {
    keystoreProperties.load(FileInputStream(keystorePropertiesFile))
}

android {
    namespace = "com.example.billing_kalimasada_mobile"
    compileSdk = flutter.compileSdkVersion
    ndkVersion = flutter.ndkVersion

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = JavaVersion.VERSION_17.toString()
    }

    signingConfigs {
        if (keystorePropertiesFile.exists()) {
            create("release") {
                keyAlias = keystoreProperties["keyAlias"] as String
                keyPassword = keystoreProperties["keyPassword"] as String
                storeFile = file(keystoreProperties["storeFile"] as String)
                storePassword = keystoreProperties["storePassword"] as String
                enableV1Signing = true
                enableV2Signing = true
            }
        }
    }

    defaultConfig {
        applicationId = "com.example.billing_kalimasada_mobile"
        minSdk = flutter.minSdkVersion
        targetSdk = flutter.targetSdkVersion
        versionCode = flutter.versionCode
        versionName = flutter.versionName
    }

    // Flavor local pakai suffix supaya bisa dipasang bareng production di HP yang sama.
    // Flavor production JANGAN pakai applicationIdSuffix (.prod dsb) — harus sama
    // dengan package di lapangan: com.example.billing_kalimasada_mobile (OTA update).
    flavorDimensions += "env"
    productFlavors {
        create("local") {
            dimension = "env"
            applicationIdSuffix = ".local"
            resValue("string", "app_name", "Kalimasada Lokal")
        }
        create("production") {
            dimension = "env"
            // JANGAN set applicationIdSuffix di sini.
            // Nama app dari res/values/strings.xml (bisa diubah panel management)
        }
    }

    // Guard: gagalkan build production jika ada yang mengembalikan suffix .prod
    afterEvaluate {
        val prod = productFlavors.findByName("production")
        val suffix = prod?.applicationIdSuffix?.trim().orEmpty()
        if (suffix.isNotEmpty()) {
            throw GradleException(
                "Flavor production tidak boleh punya applicationIdSuffix ('$suffix'). " +
                    "OTA update butuh package com.example.billing_kalimasada_mobile tanpa suffix."
            )
        }
    }

    buildTypes {
        release {
            signingConfig = if (keystorePropertiesFile.exists()) {
                signingConfigs.getByName("release")
            } else {
                signingConfigs.getByName("debug")
            }
        }
    }
}

flutter {
    source = "../.."
}
