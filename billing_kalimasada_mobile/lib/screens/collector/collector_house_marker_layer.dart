import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter_map/flutter_map.dart';
import 'package:latlong2/latlong.dart';

import '../../theme/collector_colors.dart';

/// Data marker rumah yang digambar di peta kolektor.
class CollectorHouseMarkerData {
  const CollectorHouseMarkerData({
    required this.id,
    required this.point,
    required this.color,
    required this.row,
  });

  final String id;
  final LatLng point;
  final Color color;
  final Map<String, dynamic> row;
}

/// Layer rumah yang tampilannya sama, tetapi digambar sebagai gambar jadi
/// supaya geser dan zoom peta tetap ringan saat rumah banyak.
class CollectorHouseMarkerLayer extends StatefulWidget {
  const CollectorHouseMarkerLayer({
    super.key,
    required this.markers,
    required this.selectedId,
    required this.onMarkerTap,
    required this.onBackgroundTap,
  });

  final List<CollectorHouseMarkerData> markers;
  final String? selectedId;
  final ValueChanged<Map<String, dynamic>> onMarkerTap;
  final VoidCallback onBackgroundTap;

  @override
  State<CollectorHouseMarkerLayer> createState() =>
      _CollectorHouseMarkerLayerState();
}

class _CollectorHouseMarkerLayerState extends State<CollectorHouseMarkerLayer> {
  final _HouseMarkerAtlas _atlas = _HouseMarkerAtlas();
  Offset? _pointerDown;
  bool _pointerMoved = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final dpr = MediaQuery.devicePixelRatioOf(context);
    _atlas.ensureReady(dpr).then((_) {
      if (mounted) setState(() {});
    });
  }

  @override
  void dispose() {
    _atlas.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    if (!_atlas.isReady) {
      return MarkerLayer(
        markers: [
          for (final marker in widget.markers) _legacyMarker(marker),
        ],
      );
    }

    final camera = MapCamera.of(context);
    return MobileLayerTransformer(
      child: Listener(
        behavior: HitTestBehavior.translucent,
        onPointerDown: (event) {
          _pointerDown = event.localPosition;
          _pointerMoved = false;
        },
        onPointerMove: (event) {
          final start = _pointerDown;
          if (start == null) return;
          if ((event.localPosition - start).distance > 14) {
            _pointerMoved = true;
          }
        },
        onPointerUp: (event) {
          final start = _pointerDown;
          _pointerDown = null;
          if (start == null || _pointerMoved) return;
          if ((event.localPosition - start).distance > 14) return;
          final hit = _hitTest(camera, event.localPosition);
          if (hit != null) {
            widget.onMarkerTap(hit.row);
          } else {
            widget.onBackgroundTap();
          }
        },
        onPointerCancel: (_) {
          _pointerDown = null;
          _pointerMoved = false;
        },
        child: CustomPaint(
          size: camera.size,
          painter: _HouseMarkerPainter(
            camera: camera,
            markers: widget.markers,
            selectedId: widget.selectedId,
            atlas: _atlas,
          ),
        ),
      ),
    );
  }

  CollectorHouseMarkerData? _hitTest(MapCamera camera, Offset local) {
    for (var i = widget.markers.length - 1; i >= 0; i--) {
      final marker = widget.markers[i];
      final selected = marker.id == widget.selectedId;
      final size = selected ? 34.0 : 28.0;
      final projected = camera.projectAtZoom(marker.point);
      final center =
          Offset(projected.dx, projected.dy) - camera.pixelOrigin;
      if ((local - center).distance <= (size / 2) + 4) {
        return marker;
      }
    }
    return null;
  }

  Marker _legacyMarker(CollectorHouseMarkerData marker) {
    final selected = marker.id == widget.selectedId;
    final size = selected ? 34.0 : 28.0;
    return Marker(
      point: marker.point,
      width: size,
      height: size,
      child: GestureDetector(
        onTap: () => widget.onMarkerTap(marker.row),
        child: DecoratedBox(
          decoration: BoxDecoration(
            color: marker.color,
            shape: BoxShape.circle,
            border: Border.all(
              color: Colors.white,
              width: selected ? 3 : 2,
            ),
            boxShadow: const [
              BoxShadow(
                color: Colors.black38,
                blurRadius: 4,
                offset: Offset(0, 1),
              ),
            ],
          ),
          child: Icon(
            Icons.home_rounded,
            size: selected ? 18 : 15,
            color: Colors.white,
          ),
        ),
      ),
    );
  }
}

class _HouseMarkerPainter extends CustomPainter {
  _HouseMarkerPainter({
    required this.camera,
    required this.markers,
    required this.selectedId,
    required this.atlas,
  });

  final MapCamera camera;
  final List<CollectorHouseMarkerData> markers;
  final String? selectedId;
  final _HouseMarkerAtlas atlas;

  @override
  void paint(Canvas canvas, Size size) {
    final paint = Paint()..filterQuality = FilterQuality.medium;
    final bounds = Rect.fromLTWH(0, 0, size.width, size.height).inflate(28);

    void drawMarker(CollectorHouseMarkerData marker) {
      final selected = marker.id == selectedId;
      final image = atlas.imageFor(marker.color, selected: selected);
      if (image == null) return;
      final projected = camera.projectAtZoom(marker.point);
      final center =
          Offset(projected.dx, projected.dy) - camera.pixelOrigin;
      final logical = atlas.logicalSize(selected: selected);
      final dest = Rect.fromCenter(
        center: center,
        width: logical,
        height: logical,
      );
      if (!bounds.overlaps(dest)) return;
      canvas.drawImageRect(
        image,
        Rect.fromLTWH(0, 0, image.width.toDouble(), image.height.toDouble()),
        dest,
        paint,
      );
    }

    for (final marker in markers) {
      if (marker.id == selectedId) continue;
      drawMarker(marker);
    }
    for (final marker in markers) {
      if (marker.id == selectedId) drawMarker(marker);
    }
  }

  @override
  bool shouldRepaint(covariant _HouseMarkerPainter oldDelegate) {
    return oldDelegate.camera != camera ||
        oldDelegate.markers != markers ||
        oldDelegate.selectedId != selectedId ||
        oldDelegate.atlas != atlas;
  }
}

class _HouseMarkerAtlas {
  static const double _pad = 8;
  static const List<Color> _colors = [
    FieldCollectorColors.statNonaktifIcon,
    FieldCollectorColors.statIsolirIcon,
    FieldCollectorColors.statLunasIcon,
    FieldCollectorColors.statBaruIcon,
    FieldCollectorColors.statBelumIcon,
  ];

  final Map<String, ui.Image> _images = {};
  double? _dpr;
  Future<void>? _loading;

  bool get isReady => _dpr != null && _images.isNotEmpty;

  double logicalSize({required bool selected}) {
    return (selected ? 34.0 : 28.0) + (_pad * 2);
  }

  ui.Image? imageFor(Color color, {required bool selected}) {
    return _images[_key(color, selected)];
  }

  Future<void> ensureReady(double dpr) {
    if (_dpr == dpr && _images.isNotEmpty) {
      return Future<void>.value();
    }
    return _loading ??= _bakeAll(dpr).whenComplete(() => _loading = null);
  }

  Future<void> _bakeAll(double dpr) async {
    final next = <String, ui.Image>{};
    for (final color in _colors) {
      next[_key(color, false)] = await _bake(
        color: color,
        selected: false,
        dpr: dpr,
      );
      next[_key(color, true)] = await _bake(
        color: color,
        selected: true,
        dpr: dpr,
      );
    }
    for (final image in _images.values) {
      image.dispose();
    }
    _images
      ..clear()
      ..addAll(next);
    _dpr = dpr;
  }

  Future<ui.Image> _bake({
    required Color color,
    required bool selected,
    required double dpr,
  }) async {
    final markerSize = selected ? 34.0 : 28.0;
    final borderWidth = selected ? 3.0 : 2.0;
    final iconSize = selected ? 18.0 : 15.0;
    final logical = markerSize + (_pad * 2);
    final pixel = (logical * dpr).ceil();
    final recorder = ui.PictureRecorder();
    final canvas = Canvas(recorder);
    canvas.scale(dpr);

    final center = Offset(logical / 2, logical / 2);
    final radius = markerSize / 2;

    canvas.drawCircle(
      center + const Offset(0, 1),
      radius,
      Paint()
        ..color = Colors.black38
        ..maskFilter = MaskFilter.blur(
          BlurStyle.normal,
          Shadow.convertRadiusToSigma(4),
        ),
    );
    canvas.drawCircle(center, radius, Paint()..color = color);
    canvas.drawCircle(
      center,
      radius - (borderWidth / 2),
      Paint()
        ..color = Colors.white
        ..style = PaintingStyle.stroke
        ..strokeWidth = borderWidth,
    );

    final iconPainter = TextPainter(
      text: TextSpan(
        text: String.fromCharCode(Icons.home_rounded.codePoint),
        style: TextStyle(
          fontSize: iconSize,
          fontFamily: Icons.home_rounded.fontFamily,
          package: Icons.home_rounded.fontPackage,
          color: Colors.white,
          height: 1,
        ),
      ),
      textDirection: TextDirection.ltr,
    )..layout();
    iconPainter.paint(
      canvas,
      Offset(
        center.dx - (iconPainter.width / 2),
        center.dy - (iconPainter.height / 2),
      ),
    );

    final picture = recorder.endRecording();
    final image = await picture.toImage(pixel, pixel);
    picture.dispose();
    return image;
  }

  String _key(Color color, bool selected) => '${color.toARGB32()}|$selected';

  void dispose() {
    for (final image in _images.values) {
      image.dispose();
    }
    _images.clear();
  }
}
