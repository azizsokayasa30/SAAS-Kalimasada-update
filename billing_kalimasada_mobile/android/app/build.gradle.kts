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

    // Package di lapangan saat ini: com.example.billing_kalimasada_mobile.prod
    // (APK rilis 6.2.7). OTA harus memakai package yang sama agar update menimpa app.
    flavorDimensions += "env"
    productFlavors {
        create("production") {
            dimension = "env"
            applicationIdSuffix = ".prod"
            // Nama app dari res/values/strings.xml (bisa diubah panel management)
        }
    }

    // Guard: production wajib .prod; jangan hidupkan flavor .local.
    afterEvaluate {
        if (productFlavors.findByName("local") != null) {
            throw GradleException("Flavor local/.local tidak boleh dipakai. HP hanya boleh punya satu app Kalimasada Mobile.")
        }
        val prod = productFlavors.findByName("production")
        if (prod == null) {
            throw GradleException("Flavor production wajib ada untuk Kalimasada Mobile.")
        }
        val suffix = prod.applicationIdSuffix?.trim().orEmpty()
        if (suffix != ".prod") {
            throw GradleException(
                "Flavor production wajib applicationIdSuffix '.prod' (sekarang '$suffix'). " +
                    "OTA harus menimpa package com.example.billing_kalimasada_mobile.prod."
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
