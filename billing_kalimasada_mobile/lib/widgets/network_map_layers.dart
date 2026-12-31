import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter_map/flutter_map.dart';
import 'package:latlong2/latlong.dart';

/// Marker pelanggan di peta Mapping. Tampilan sama, digambar dari gambar jadi.
class NetworkCustomerMarkerData {
  const NetworkCustomerMarkerData({
    required this.point,
    required this.online,
    required this.row,
  });

  final LatLng point;
  final bool online;
  final Map<String, dynamic> row;
}

/// Marker ODP di peta Mapping.
class NetworkOdpMarkerData {
  const NetworkOdpMarkerData({
    required this.point,
    required this.status,
    required this.odpId,
  });

  final LatLng point;
  final String status;
  final String odpId;
}

/// Layer pelanggan + ODP yang digambar sekaligus supaya geser peta tetap ringan.
class NetworkMapMarkerLayer extends StatefulWidget {
  const NetworkMapMarkerLayer({
    super.key,
    required this.customers,
    required this.odps,
    required this.onCustomerTap,
    required this.onOdpTap,
    required this.onBackgroundTap,
  });

  final List<NetworkCustomerMarkerData> customers;
  final List<NetworkOdpMarkerData> odps;
  final ValueChanged<Map<String, dynamic>> onCustomerTap;
  final ValueChanged<String> onOdpTap;
  final VoidCallback onBackgroundTap;

  @override
  State<NetworkMapMarkerLayer> createState() => _NetworkMapMarkerLayerState();
}

class _NetworkMapMarkerLayerState extends State<NetworkMapMarkerLayer> {
  final _NetworkMarkerAtlas _atlas = _NetworkMarkerAtlas();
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
          final odp = _hitOdp(camera, event.localPosition);
          if (odp != null) {
            widget.onOdpTap(odp.odpId);
            return;
          }
          final customer = _hitCustomer(camera, event.localPosition);
          if (customer != null) {
            widget.onCustomerTap(customer.row);
            return;
          }
          widget.onBackgroundTap();
        },
        onPointerCancel: (_) {
          _pointerDown = null;
          _pointerMoved = false;
        },
        child: CustomPaint(
          size: camera.size,
          painter: _NetworkMarkerPainter(
            camera: camera,
            customers: widget.customers,
            odps: widget.odps,
            atlas: _atlas,
          ),
        ),
      ),
    );
  }

  Offset _localPoint(MapCamera camera, LatLng point) {
    final projected = camera.projectAtZoom(point);
    return Offset(projected.dx, projected.dy) - camera.pixelOrigin;
  }

  NetworkOdpMarkerData? _hitOdp(MapCamera camera, Offset local) {
    for (var i = widget.odps.length - 1; i >= 0; i--) {
      final marker = widget.odps[i];
      final anchor = _localPoint(camera, marker.point);
      final rect = Rect.fromLTWH(anchor.dx - 13, anchor.dy - 30, 26, 30);
      if (rect.inflate(4).contains(local)) return marker;
    }
    return null;
  }

  NetworkCustomerMarkerData? _hitCustomer(MapCamera camera, Offset local) {
    for (var i = widget.customers.length - 1; i >= 0; i--) {
      final marker = widget.customers[i];
      final center = _localPoint(camera, marker.point);
      if ((local - center).distance <= 14) return marker;
    }
    return null;
  }
}

class _NetworkMarkerPainter extends CustomPainter {
  _NetworkMarkerPainter({
    required this.camera,
    required this.customers,
    required this.odps,
    required this.atlas,
  });

  final MapCamera camera;
  final List<NetworkCustomerMarkerData> customers;
  final List<NetworkOdpMarkerData> odps;
  final _NetworkMarkerAtlas atlas;

  @override
  void paint(Canvas canvas, Size size) {
    if (!atlas.isReady) return;
    final paint = Paint()..filterQuality = FilterQuality.medium;
    final bounds = Rect.fromLTWH(0, 0, size.width, size.height).inflate(36);

    Offset localOf(LatLng point) {
      final projected = camera.projectAtZoom(point);
      return Offset(projected.dx, projected.dy) - camera.pixelOrigin;
    }

    void drawImage(ui.Image image, Rect dest) {
      if (!bounds.overlaps(dest)) return;
      canvas.drawImageRect(
        image,
        Rect.fromLTWH(0, 0, image.width.toDouble(), image.height.toDouble()),
        dest,
        paint,
      );
    }

    for (final marker in customers) {
      final image = atlas.customerImage(online: marker.online);
      if (image == null) continue;
      final center = localOf(marker.point);
      drawImage(
        image,
        Rect.fromCenter(center: center, width: 20, height: 20),
      );
    }

    for (final marker in odps) {
      final image = atlas.odpImage(marker.status);
      if (image == null) continue;
      final anchor = localOf(marker.point);
      drawImage(
        image,
        Rect.fromLTWH(anchor.dx - 13, anchor.dy - 30, 26, 30),
      );
    }
  }

  @override
  bool shouldRepaint(covariant _NetworkMarkerPainter oldDelegate) {
    return oldDelegate.camera != camera ||
        oldDelegate.customers != customers ||
        oldDelegate.odps != odps ||
        oldDelegate.atlas != atlas;
  }
}

/// Titik alur kabel digambar langsung, tanpa membangun marker tiap frame.
class NetworkMapFlowLayer extends StatelessWidget {
  const NetworkMapFlowLayer({
    super.key,
    required this.animation,
    required this.cableSegments,
    required this.backboneSegments,
    required this.cableColor,
    required this.backboneColor,
    required this.enabled,
  });

  final Animation<double> animation;
  final List<List<LatLng>> cableSegments;
  final List<List<LatLng>> backboneSegments;
  final Color cableColor;
  final Color backboneColor;
  final bool enabled;

  @override
  Widget build(BuildContext context) {
    if (!enabled) return const SizedBox.shrink();
    final camera = MapCamera.of(context);
    return MobileLayerTransformer(
      child: CustomPaint(
        size: camera.size,
        painter: _NetworkFlowPainter(
          camera: camera,
          animation: animation,
          cableSegments: cableSegments,
          backboneSegments: backboneSegments,
          cableColor: cableColor,
          backboneColor: backboneColor,
        ),
      ),
    );
  }
}

class _NetworkFlowPainter extends CustomPainter {
  _NetworkFlowPainter({
    required this.camera,
    required this.animation,
    required this.cableSegments,
    required this.backboneSegments,
    required this.cableColor,
    required this.backboneColor,
  }) : super(repaint: animation);

  final MapCamera camera;
  final Animation<double> animation;
  final List<List<LatLng>> cableSegments;
  final List<List<LatLng>> backboneSegments;
  final Color cableColor;
  final Color backboneColor;

  @override
  void paint(Canvas canvas, Size size) {
    final bounds = Rect.fromLTWH(0, 0, size.width, size.height).inflate(8);
    _drawDots(
      canvas,
      bounds,
      cableSegments,
      cableColor,
      animation.value,
    );
    _drawDots(
      canvas,
      bounds,
      backboneSegments,
      backboneColor,
      (animation.value + 0.35) % 1.0,
    );
  }

  void _drawDots(
    Canvas canvas,
    Rect bounds,
    List<List<LatLng>> segments,
    Color color,
    double t,
  ) {
    final fill = Paint()..color = color;
    final stroke = Paint()
      ..color = Colors.white
      ..style = PaintingStyle.stroke
      ..strokeWidth = 0.8;
    for (final segment in segments) {
      if (segment.length < 2) continue;
      final a = segment.first;
      final b = segment.last;
      final point = LatLng(
        a.latitude + ((b.latitude - a.latitude) * t),
        a.longitude + ((b.longitude - a.longitude) * t),
      );
      final projected = camera.projectAtZoom(point);
      final center =
          Offset(projected.dx, projected.dy) - camera.pixelOrigin;
      if (!bounds.contains(center)) continue;
      canvas.drawCircle(center, 3.4, fill);
      canvas.drawCircle(center, 3.4, stroke);
    }
  }

  @override
  bool shouldRepaint(covariant _NetworkFlowPainter oldDelegate) {
    return oldDelegate.camera != camera ||
        oldDelegate.cableSegments != cableSegments ||
        oldDelegate.backboneSegments != backboneSegments ||
        oldDelegate.cableColor != cableColor ||
        oldDelegate.backboneColor != backboneColor;
  }
}

class _NetworkMarkerAtlas {
  final Map<String, ui.Image> _images = {};
  double? _dpr;
  Future<void>? _loading;

  bool get isReady => _dpr != null && _images.isNotEmpty;

  ui.Image? customerImage({required bool online}) =>
      _images[online ? 'customer-on' : 'customer-off'];

  ui.Image? odpImage(String status) {
    final key = _odpKey(status);
    return _images[key] ?? _images['odp-active'];
  }

  Future<void> ensureReady(double dpr) {
    if (_dpr == dpr && _images.isNotEmpty) {
      return Future<void>.value();
    }
    return _loading ??= _bakeAll(dpr).whenComplete(() => _loading = null);
  }

  Future<void> _bakeAll(double dpr) async {
    final next = <String, ui.Image>{
      'customer-on': await _bakeCustomer(
        color: const Color(0xFF2196F3),
        dpr: dpr,
      ),
      'customer-off': await _bakeCustomer(
        color: const Color(0xFFDC3545),
        dpr: dpr,
      ),
      'odp-active': await _bakeOdp(status: 'active', dpr: dpr),
      'odp-inactive': await _bakeOdp(status: 'inactive', dpr: dpr),
      'odp-maintenance': await _bakeOdp(status: 'maintenance', dpr: dpr),
    };
    for (final image in _images.values) {
      image.dispose();
    }
    _images
      ..clear()
      ..addAll(next);
    _dpr = dpr;
  }

  Future<ui.Image> _bakeCustomer({
    required Color color,
    required double dpr,
  }) async {
    const logical = 20.0;
    final pixel = (logical * dpr).ceil();
    final recorder = ui.PictureRecorder();
    final canvas = Canvas(recorder);
    canvas.scale(dpr);
    final center = const Offset(logical / 2, logical / 2);
    canvas.drawCircle(center, logical / 2, Paint()..color = color);
    canvas.drawCircle(
      center,
      (logical / 2) - 0.5,
      Paint()
        ..color = Colors.white
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1,
    );
    _paintIcon(
      canvas,
      icon: Icons.home_rounded,
      size: 11,
      center: center,
    );
    return _finish(recorder, pixel, pixel);
  }

  Future<ui.Image> _bakeOdp({
    required String status,
    required double dpr,
  }) async {
    const width = 26.0;
    const height = 30.0;
    const d = 24.0;
    final inactive = status == 'inactive';
    final maintenance = status == 'maintenance';
    final fill = inactive
        ? const Color(0xFFC4C4C4)
        : maintenance
        ? const Color(0xFFFFCA28)
        : const Color(0xFFFFC107);
    final stroke = inactive
        ? const Color(0xFF9E9E9E)
        : maintenance
        ? const Color(0xFFFF9800)
        : const Color(0xFFF9A825);
    final icon = maintenance
        ? Icons.settings_input_component_rounded
        : Icons.settings_input_antenna_rounded;

    final pixelW = (width * dpr).ceil();
    final pixelH = (height * dpr).ceil();
    final recorder = ui.PictureRecorder();
    final canvas = Canvas(recorder);
    canvas.scale(dpr);

    final circleCenter = const Offset(width / 2, d / 2);
    canvas.drawCircle(
      circleCenter + const Offset(0, 1),
      d / 2,
      Paint()
        ..color = Colors.black26
        ..maskFilter = MaskFilter.blur(
          BlurStyle.normal,
          Shadow.convertRadiusToSigma(4),
        ),
    );
    canvas.drawCircle(circleCenter, d / 2, Paint()..color = fill);
    canvas.drawCircle(
      circleCenter,
      (d / 2) - 1,
      Paint()
        ..color = Colors.white
        ..style = PaintingStyle.stroke
        ..strokeWidth = 2,
    );
    _paintIcon(canvas, icon: icon, size: d * 0.48, center: circleCenter);

    final pinTop = d - 2;
    final pinPath = ui.Path()
      ..moveTo((width / 2) - (d * 0.18), pinTop)
      ..lineTo((width / 2) + (d * 0.18), pinTop)
      ..lineTo(width / 2, pinTop + (d * 0.28))
      ..close();
    canvas.drawPath(pinPath, Paint()..color = fill);

    final dotCenter = Offset(width / 2, d + (d * 0.10) + (d * 0.08));
    canvas.drawCircle(dotCenter, d * 0.08, Paint()..color = stroke);
    canvas.drawCircle(
      dotCenter,
      d * 0.08,
      Paint()
        ..color = Colors.white70
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1,
    );

    return _finish(recorder, pixelW, pixelH);
  }

  void _paintIcon(
    Canvas canvas, {
    required IconData icon,
    required double size,
    required Offset center,
  }) {
    final painter = TextPainter(
      text: TextSpan(
        text: String.fromCharCode(icon.codePoint),
        style: TextStyle(
          fontSize: size,
          fontFamily: icon.fontFamily,
          package: icon.fontPackage,
          color: Colors.white,
          height: 1,
        ),
      ),
      textDirection: TextDirection.ltr,
    )..layout();
    painter.paint(
      canvas,
      Offset(center.dx - (painter.width / 2), center.dy - (painter.height / 2)),
    );
  }

  Future<ui.Image> _finish(
    ui.PictureRecorder recorder,
    int width,
    int height,
  ) async {
    final picture = recorder.endRecording();
    final image = await picture.toImage(width, height);
    picture.dispose();
    return image;
  }

  String _odpKey(String status) {
    final s = status.toLowerCase();
    if (s == 'inactive') return 'odp-inactive';
    if (s == 'maintenance') return 'odp-maintenance';
    return 'odp-active';
  }

  void dispose() {
    for (final image in _images.values) {
      image.dispose();
    }
    _images.clear();
  }
}
