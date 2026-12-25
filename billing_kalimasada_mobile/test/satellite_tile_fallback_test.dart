import 'dart:io';
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:billing_kalimasada_mobile/widgets/satellite_tile_layer.dart';
import 'package:flutter_map/flutter_map.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

Uint8List _fixture(String name) {
  return File('test/fixtures/$name').readAsBytesSync();
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  final missing = _fixture('esri_missing.jpg');
  final purwokertoZ18 = _fixture('esri_z18_purwokerto.jpg');
  final jakartaZ19 = _fixture('esri_z19_jakarta.jpg');

  test('mengenali tile Esri yang belum punya citra', () {
    expect(isEsriMissingImageryTile(missing), isTrue);
    expect(isEsriMissingImageryTile(purwokertoZ18), isFalse);
    expect(isEsriMissingImageryTile(Uint8List.fromList([1, 2, 3])), isFalse);
  });

  test('zoom tinggi di Purwokerto tetap menampilkan citra satelit', () async {
    final client = MockClient((request) async {
      final path = request.url.path;
      if (path.endsWith('/19/272957/421941')) {
        return http.Response.bytes(missing, 200);
      }
      if (path.endsWith('/18/136478/210970')) {
        return http.Response.bytes(purwokertoZ18, 200);
      }
      return http.Response('missing', 404);
    });
    final provider = SatelliteFallbackTileProvider(httpClient: client);
    addTearDown(provider.dispose);

    final bytes = await provider.loadTileBytes(
      const TileCoordinates(421941, 272957, 19),
    );

    expect(isEsriMissingImageryTile(bytes), isFalse);
    expect(bytes, isNot(missing));

    final codec = await ui.instantiateImageCodec(bytes);
    final frame = await codec.getNextFrame();
    expect(frame.image.width, 256);
    expect(frame.image.height, 256);
    frame.image.dispose();

    await File('/tmp/tiles/fallback_z19.png').writeAsBytes(bytes);
  });

  test('citra zoom 18 yang tersedia tidak diganti', () async {
    final client = MockClient((request) async {
      if (request.url.path.endsWith('/18/136478/210970')) {
        return http.Response.bytes(purwokertoZ18, 200);
      }
      return http.Response('missing', 404);
    });
    final provider = SatelliteFallbackTileProvider(httpClient: client);
    addTearDown(provider.dispose);

    final loaded = await provider.loadTileBytes(
      const TileCoordinates(210970, 136478, 18),
    );
    expect(loaded, purwokertoZ18);
  });

  test('citra zoom 19 yang tersedia tetap dipakai', () async {
    final client = MockClient((request) async {
      if (request.url.path.endsWith('/19/271203/417749')) {
        return http.Response.bytes(jakartaZ19, 200);
      }
      return http.Response('missing', 404);
    });
    final provider = SatelliteFallbackTileProvider(httpClient: client);
    addTearDown(provider.dispose);

    final loaded = await provider.loadTileBytes(
      const TileCoordinates(417749, 271203, 19),
    );
    expect(loaded, jakartaZ19);
  });
}
