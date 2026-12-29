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

    // Satu aplikasi saja: Kalimasada Mobile.
    // JANGAN pakai applicationIdSuffix (.prod / .local) — OTA harus menimpa
    // package di lapangan: com.example.billing_kalimasada_mobile.
    flavorDimensions += "env"
    productFlavors {
        create("production") {
            dimension = "env"
            // JANGAN set applicationIdSuffix di sini.
            // Nama app dari res/values/strings.xml (bisa diubah panel management)
        }
    }

    // Guard: gagalkan build jika package dipecah lagi (.prod / .local).
    afterEvaluate {
        productFlavors.forEach { flavor ->
            val suffix = flavor.applicationIdSuffix?.trim().orEmpty()
            if (suffix.isNotEmpty()) {
                throw GradleException(
                    "Flavor '${flavor.name}' tidak boleh punya applicationIdSuffix ('$suffix'). " +
                        "HP hanya boleh punya satu app: com.example.billing_kalimasada_mobile."
                )
            }
        }
        val prod = productFlavors.findByName("production")
        if (prod == null) {
            throw GradleException("Flavor production wajib ada untuk Kalimasada Mobile.")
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
