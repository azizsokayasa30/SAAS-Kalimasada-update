import 'dart:async';
import 'dart:ui' as ui;

import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_map/flutter_map.dart';
import 'package:http/http.dart' as http;

/// Batas zoom peta satelit. Di atas ini citra hanya diperbesar.
const double kSatelliteMapMaxZoom = 20;

const String kSatelliteTileUrlTemplate =
    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';

const String kMapUserAgentPackageName =
    'com.example.billing_kalimasada_mobile';

/// Tile abu-abu Esri bertuliskan "Map data not yet available".
/// Ukurannya selalu 2521 byte dan identik di semua lokasi yang belum punya citra.
const int kEsriMissingImageryTileLength = 2521;
const int kEsriMissingImageryTileFnv = 0x92d9118f;

bool isEsriMissingImageryTile(Uint8List bytes) {
  if (bytes.length != kEsriMissingImageryTileLength) return false;
  var hash = 0x811c9dc5;
  for (final value in bytes) {
    hash ^= value;
    hash = (hash * 0x01000193) & 0xffffffff;
  }
  return hash == kEsriMissingImageryTileFnv;
}

/// Layer satelit yang tetap menampilkan peta saat zoom melewati citra tersedia.
class SatelliteTileLayer extends StatefulWidget {
  const SatelliteTileLayer({
    super.key,
    this.keepBuffer = 2,
    this.panBuffer = 1,
  });

  final int keepBuffer;
  final int panBuffer;

  @override
  State<SatelliteTileLayer> createState() => _SatelliteTileLayerState();
}

class _SatelliteTileLayerState extends State<SatelliteTileLayer> {
  late final SatelliteFallbackTileProvider _tileProvider;

  @override
  void initState() {
    super.initState();
    _tileProvider = SatelliteFallbackTileProvider();
  }

  @override
  void dispose() {
    _tileProvider.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return TileLayer(
      urlTemplate: kSatelliteTileUrlTemplate,
      userAgentPackageName: kMapUserAgentPackageName,
      maxNativeZoom: 19,
      keepBuffer: widget.keepBuffer,
      panBuffer: widget.panBuffer,
      tileProvider: _tileProvider,
    );
  }
}

/// Jika tile zoom tinggi belum tersedia, potong citra zoom induk lalu perbesar.
class SatelliteFallbackTileProvider extends TileProvider {
  SatelliteFallbackTileProvider({http.Client? httpClient})
    : _httpClient = httpClient ?? http.Client(),
      _ownsClient = httpClient == null;

  final http.Client _httpClient;
  final bool _ownsClient;
  final Map<String, Uint8List> _cache = {};
  final Map<String, Future<Uint8List>> _pending = {};
  static const int _maxCacheEntries = 480;

  @override
  ImageProvider getImage(TileCoordinates coordinates, TileLayer options) {
    return _SatelliteTileImage(
      coordinates: coordinates,
      provider: this,
    );
  }

  Future<Uint8List> loadTileBytes(TileCoordinates coordinates) async {
    final outputKey =
        'out/${coordinates.z}/${coordinates.y}/${coordinates.x}';
    final cachedOutput = _cache.remove(outputKey);
    if (cachedOutput != null) {
      _cache[outputKey] = cachedOutput;
      return cachedOutput;
    }

    final bytes = await _fetchTile(coordinates.z, coordinates.x, coordinates.y);
    if (!isEsriMissingImageryTile(bytes)) return bytes;

    for (var dz = 1; dz <= coordinates.z; dz++) {
      final parentZ = coordinates.z - dz;
      final parentX = coordinates.x >> dz;
      final parentY = coordinates.y >> dz;
      final parentBytes = await _fetchTile(parentZ, parentX, parentY);
      if (isEsriMissingImageryTile(parentBytes)) continue;
      final cropped = await cropParentTile(
        parentBytes: parentBytes,
        childX: coordinates.x,
        childY: coordinates.y,
        zoomDelta: dz,
      );
      _remember(outputKey, cropped);
      return cropped;
    }

    return bytes;
  }

  Future<Uint8List> _fetchTile(int z, int x, int y) {
    final key = '$z/$y/$x';
    final cached = _cache.remove(key);
    if (cached != null) {
      _cache[key] = cached;
      return Future<Uint8List>.value(cached);
    }

    return _pending.putIfAbsent(key, () async {
      try {
        final uri = Uri.parse(
          'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/$z/$y/$x',
        );
        final response = await _httpClient.get(uri, headers: headers);
        if (response.statusCode != 200) {
          throw Exception('Gagal memuat tile satelit $key (${response.statusCode})');
        }
        final bytes = response.bodyBytes;
        _remember(key, bytes);
        return bytes;
      } finally {
        _pending.remove(key);
      }
    });
  }

  void _remember(String key, Uint8List bytes) {
    _cache.remove(key);
    if (_cache.length >= _maxCacheEntries) {
      _cache.remove(_cache.keys.first);
    }
    _cache[key] = bytes;
  }

  @override
  void dispose() {
    if (_ownsClient) _httpClient.close();
    _cache.clear();
    _pending.clear();
    super.dispose();
  }
}

Future<Uint8List> cropParentTile({
  required Uint8List parentBytes,
  required int childX,
  required int childY,
  required int zoomDelta,
}) async {
  final codec = await ui.instantiateImageCodec(parentBytes);
  final frame = await codec.getNextFrame();
  final image = frame.image;
  try {
    final divisions = 1 << zoomDelta;
    final srcWidth = image.width / divisions;
    final srcHeight = image.height / divisions;
    final srcLeft = (childX % divisions) * srcWidth;
    final srcTop = (childY % divisions) * srcHeight;

    final recorder = ui.PictureRecorder();
    final canvas = Canvas(recorder);
    canvas.drawImageRect(
      image,
      Rect.fromLTWH(srcLeft, srcTop, srcWidth, srcHeight),
      Rect.fromLTWH(0, 0, image.width.toDouble(), image.height.toDouble()),
      Paint()..filterQuality = FilterQuality.medium,
    );
    final cropped = await recorder.endRecording().toImage(
      image.width,
      image.height,
    );
    try {
      final data = await cropped.toByteData(format: ui.ImageByteFormat.png);
      if (data == null) {
        throw Exception('Gagal menyusun ulang tile satelit');
      }
      return data.buffer.asUint8List();
    } finally {
      cropped.dispose();
    }
  } finally {
    image.dispose();
  }
}

@immutable
class _SatelliteTileImage extends ImageProvider<_SatelliteTileImage> {
  const _SatelliteTileImage({
    required this.coordinates,
    required this.provider,
  });

  final TileCoordinates coordinates;
  final SatelliteFallbackTileProvider provider;

  @override
  Future<_SatelliteTileImage> obtainKey(ImageConfiguration configuration) {
    return SynchronousFuture<_SatelliteTileImage>(this);
  }

  @override
  ImageStreamCompleter loadImage(
    _SatelliteTileImage key,
    ImageDecoderCallback decode,
  ) {
    return MultiFrameImageStreamCompleter(
      codec: _load(key, decode),
      scale: 1,
      debugLabel: 'satellite-tile-${key.coordinates}',
    );
  }

  Future<ui.Codec> _load(
    _SatelliteTileImage key,
    ImageDecoderCallback decode,
  ) async {
    final bytes = await key.provider.loadTileBytes(key.coordinates);
    final buffer = await ui.ImmutableBuffer.fromUint8List(bytes);
    return decode(buffer);
  }

  @override
  bool operator ==(Object other) {
    return other is _SatelliteTileImage && other.coordinates == coordinates;
  }

  @override
  int get hashCode => coordinates.hashCode;
}
