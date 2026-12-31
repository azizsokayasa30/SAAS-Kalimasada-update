import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_map/flutter_map.dart';
import 'package:geolocator/geolocator.dart';
import 'package:intl/intl.dart';
import 'package:latlong2/latlong.dart';
import 'package:provider/provider.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../services/api_client.dart';
import '../../store/collector_provider.dart';
import '../../theme/collector_colors.dart';
import '../../widgets/satellite_tile_layer.dart';
import 'collector_area_filter_sheet.dart';
import 'collector_customer_detail_sheet.dart';
import 'collector_house_marker_layer.dart';
import 'collector_payment_status_badge.dart';

String _rupiah(num? v) {
  final n = (v ?? 0).round();
  return 'Rp ${NumberFormat.decimalPattern('id_ID').format(n)}';
}

num? _coerceNum(dynamic v) {
  if (v == null) return null;
  if (v is num) return v;
  if (v is String) return num.tryParse(v);
  return num.tryParse(v.toString());
}

double? _coord(dynamic v) {
  if (v == null) return null;
  if (v is num) return v.toDouble();
  return double.tryParse(v.toString().trim());
}

bool _hasUsableLocation(Map<String, dynamic> row) {
  final lat = _coord(row['latitude']);
  final lng = _coord(row['longitude']);
  if (lat == null || lng == null) return false;
  if (lat == 0 && lng == 0) return false;
  return lat.abs() <= 90 && lng.abs() <= 180;
}

class _MapKind {
  const _MapKind({required this.color, required this.label});

  final Color color;
  final String label;
}

_MapKind _kindFor(Map<String, dynamic> row) {
  final st = (row['status']?.toString() ?? '').toLowerCase();
  final ps = (row['payment_status']?.toString() ?? '').toLowerCase();
  final life = (row['lifetime_payment_status']?.toString() ?? ps).toLowerCase();
  if (st == 'inactive' || st == 'nonaktif') {
    return const _MapKind(
      color: FieldCollectorColors.statNonaktifIcon,
      label: 'Nonaktif',
    );
  }
  if (st == 'suspended' ||
      st == 'suspend' ||
      st == 'isolir' ||
      st == 'isolated') {
    return const _MapKind(
      color: FieldCollectorColors.statIsolirIcon,
      label: 'Isolir',
    );
  }
  if (ps == 'paid' || (ps == 'no_invoice' && life == 'paid')) {
    return const _MapKind(
      color: FieldCollectorColors.statLunasIcon,
      label: 'Lunas',
    );
  }
  if (life == 'no_invoice') {
    return const _MapKind(
      color: FieldCollectorColors.statBaruIcon,
      label: 'Baru',
    );
  }
  return const _MapKind(
    color: FieldCollectorColors.statBelumIcon,
    label: 'Belum lunas',
  );
}

class _StatusFilterOption {
  const _StatusFilterOption({
    required this.value,
    required this.label,
    required this.color,
  });

  final String value;
  final String label;
  final Color color;
}

const _statusFilterOptions = [
  _StatusFilterOption(
    value: '',
    label: 'Semua',
    color: FieldCollectorColors.primaryContainer,
  ),
  _StatusFilterOption(
    value: 'unpaid',
    label: 'Belum Lunas',
    color: FieldCollectorColors.statBelumIcon,
  ),
  _StatusFilterOption(
    value: 'paid',
    label: 'Lunas',
    color: FieldCollectorColors.statLunasIcon,
  ),
  _StatusFilterOption(
    value: 'isolir',
    label: 'Isolir',
    color: FieldCollectorColors.statIsolirIcon,
  ),
  _StatusFilterOption(
    value: 'nonaktif',
    label: 'Nonaktif',
    color: FieldCollectorColors.statNonaktifIcon,
  ),
  _StatusFilterOption(
    value: 'baru',
    label: 'Baru',
    color: FieldCollectorColors.statBaruIcon,
  ),
];

_StatusFilterOption _statusOptionFor(String value) {
  for (final option in _statusFilterOptions) {
    if (option.value == value) return option;
  }
  return _statusFilterOptions.first;
}

class _MappedCustomer {
  _MappedCustomer(this.row)
    : point = LatLng(_coord(row['latitude'])!, _coord(row['longitude'])!),
      kind = _kindFor(row),
      id = row['id']?.toString() ?? '';

  final Map<String, dynamic> row;
  final LatLng point;
  final _MapKind kind;
  final String id;
}

/// Peta pelanggan kolektor: rumah yang sudah ditag GPS, default belum lunas.
class CollectorCustomerMapScreen extends StatefulWidget {
  const CollectorCustomerMapScreen({super.key, this.embedded = false});

  /// `true` saat peta dipakai sebagai tab, tanpa tombol kembali.
  final bool embedded;

  @override
  State<CollectorCustomerMapScreen> createState() =>
      _CollectorCustomerMapScreenState();
}

class _CollectorCustomerMapScreenState extends State<CollectorCustomerMapScreen>
    with WidgetsBindingObserver {
  final MapController _mapController = MapController();
  final TextEditingController _search = TextEditingController();
  final Map<String, List<Map<String, dynamic>>> _rowsCache = {};
  late final ThemeData _theme;

  static const LatLng _defaultCenter = LatLng(-7.404620, 109.724536);

  bool _mapReady = false;
  bool _loading = true;
  bool _locating = false;
  String? _error;
  String _status = 'unpaid';
  String _areaFilter = '';
  List<Map<String, dynamic>> _rows = [];
  List<_MappedCustomer> _mappedCustomers = const [];
  List<CollectorHouseMarkerData> _houseMarkers = const [];
  int _untaggedCount = 0;
  Map<String, dynamic>? _selected;
  LatLng? _gps;
  int _loadSeq = 0;
  Timer? _searchDebounce;
  bool _ignoreNextMapTap = false;
  bool _retryLocateOnResume = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _theme = ThemeData(
      useMaterial3: true,
      brightness: Brightness.light,
      scaffoldBackgroundColor: FieldCollectorColors.dashboardCanvas,
      colorScheme:
          ColorScheme.fromSeed(
            seedColor: FieldCollectorColors.primaryContainer,
            brightness: Brightness.light,
          ).copyWith(
            surface: Colors.white,
            onSurface: FieldCollectorColors.onSurface,
            onSurfaceVariant: FieldCollectorColors.onSurfaceVariant,
          ),
    );
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      context.read<CollectorProvider>().fetchCollectorAreas();
      _load();
    });
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _searchDebounce?.cancel();
    _search.dispose();
    _mapController.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state != AppLifecycleState.resumed || !_retryLocateOnResume) return;
    _retryLocateOnResume = false;
    _locateMe();
  }

  ({int month, int year}) get _period {
    final col = context.read<CollectorProvider>();
    final now = DateTime.now();
    return (
      month: col.overviewMonth ?? now.month,
      year: col.overviewYear ?? now.year,
    );
  }

  String _cacheKey({String? status, String? area}) {
    final period = _period;
    return '${status ?? _status}|${area ?? _areaFilter}|${period.month}|${period.year}';
  }

  void _rebuildVisibleRows() {
    final q = _search.text.trim().toLowerCase();
    final visible = q.isEmpty
        ? _rows
        : _rows.where((row) {
            final name = (row['name']?.toString() ?? '').toLowerCase();
            final id = (row['customer_id']?.toString() ?? '').toLowerCase();
            final user = (row['username']?.toString() ?? '').toLowerCase();
            final addr = (row['address']?.toString() ?? '').toLowerCase();
            return name.contains(q) ||
                id.contains(q) ||
                user.contains(q) ||
                addr.contains(q);
          }).toList();
    final mapped = <_MappedCustomer>[];
    var untagged = 0;
    for (final row in visible) {
      if (_hasUsableLocation(row)) {
        mapped.add(_MappedCustomer(row));
      } else {
        untagged++;
      }
    }
    _mappedCustomers = mapped;
    _houseMarkers = [
      for (final item in mapped)
        CollectorHouseMarkerData(
          id: item.id,
          point: item.point,
          color: item.kind.color,
          row: item.row,
        ),
    ];
    _untaggedCount = untagged;
  }

  Future<List<Map<String, dynamic>>> _fetchRows({
    required String status,
    required String area,
  }) async {
    final period = _period;
    final params = <String>[
      if (status.isNotEmpty) 'status=${Uri.encodeComponent(status)}',
      if (area.trim().isNotEmpty) 'area=${Uri.encodeComponent(area.trim())}',
      period.month == 0 ? 'month=all' : 'month=${period.month}',
      'year=${period.year}',
    ];
    final r = await ApiClient.get(
      '/api/mobile-adapter/collector/customers?${params.join('&')}',
    );
    final body = ApiClient.decodeJsonObject(
      r,
      debugLabel: 'collector/customers-map',
    );
    if (r.statusCode != 200 || body['success'] != true) {
      throw Exception(body['message']?.toString() ?? 'Gagal memuat pelanggan');
    }
    final raw = body['data'];
    if (raw is! List) return <Map<String, dynamic>>[];
    return raw
        .whereType<Map>()
        .map((e) => Map<String, dynamic>.from(e))
        .toList();
  }

  void _applyRows(List<Map<String, dynamic>> list) {
    _rows = list;
    _loading = false;
    _error = null;
    if (_selected != null) {
      final id = _selected!['id']?.toString();
      Map<String, dynamic>? found;
      for (final row in list) {
        if (row['id']?.toString() == id) {
          found = row;
          break;
        }
      }
      _selected = found;
    }
    _rebuildVisibleRows();
  }

  Future<void> _load({bool force = false}) async {
    final seq = ++_loadSeq;
    final key = _cacheKey();
    final cached = force ? null : _rowsCache[key];
    if (cached != null) {
      setState(() => _applyRows(cached));
      _fitToMarkers();
      unawaited(_prefetchAllCustomers());
      return;
    }

    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final list = await _fetchRows(status: _status, area: _areaFilter);
      if (!mounted || seq != _loadSeq) return;
      _rowsCache[key] = list;
      setState(() => _applyRows(list));
      _fitToMarkers();
      unawaited(_prefetchAllCustomers());
    } catch (e) {
      if (!mounted || seq != _loadSeq) return;
      setState(() {
        _loading = false;
        _error = e.toString().replaceFirst('Exception: ', '');
      });
    }
  }

  Future<void> _prefetchAllCustomers() async {
    if (_status.isEmpty) return;
    final key = _cacheKey(status: '');
    if (_rowsCache.containsKey(key)) return;
    try {
      final list = await _fetchRows(status: '', area: _areaFilter);
      if (!mounted) return;
      _rowsCache[key] = list;
    } catch (_) {
      // Prefetch gagal tidak mengganggu peta yang sedang dipakai.
    }
  }

  void _fitToMarkers() {
    if (!_mapReady) return;
    final points = [for (final item in _mappedCustomers) item.point];
    if (points.isEmpty) {
      if (_gps != null) {
        _mapController.move(_gps!, 16);
      }
      return;
    }
    if (points.length == 1) {
      _mapController.move(points.first, 17);
      return;
    }
    _mapController.fitCamera(
      CameraFit.bounds(
        bounds: LatLngBounds.fromPoints(points),
        padding: const EdgeInsets.fromLTRB(36, 120, 36, 220),
        maxZoom: 17,
      ),
    );
  }

  Future<void> _locateMe() async {
    if (_locating) return;
    setState(() => _locating = true);
    try {
      final enabled = await Geolocator.isLocationServiceEnabled();
      if (!enabled) {
        if (!mounted) return;
        final openSettings = await _confirmOpenLocationSettings(
          title: 'Lokasi HP belum aktif',
          message:
              'Tombol Lokasi butuh GPS. Nyalakan lokasi di pengaturan, lalu kembali ke peta.',
        );
        if (openSettings) {
          _retryLocateOnResume = true;
          await Geolocator.openLocationSettings();
        }
        return;
      }
      var permission = await Geolocator.checkPermission();
      if (permission == LocationPermission.denied) {
        permission = await Geolocator.requestPermission();
      }
      if (permission == LocationPermission.deniedForever) {
        if (!mounted) return;
        final openSettings = await _confirmOpenLocationSettings(
          title: 'Izin lokasi ditolak',
          message:
              'Izinkan lokasi untuk aplikasi ini di pengaturan, lalu kembali ke peta.',
        );
        if (openSettings) {
          _retryLocateOnResume = true;
          await Geolocator.openAppSettings();
        }
        return;
      }
      if (permission == LocationPermission.denied) {
        if (!mounted) return;
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(const SnackBar(content: Text('Izin lokasi ditolak.')));
        return;
      }
      final pos = await Geolocator.getCurrentPosition(
        locationSettings: const LocationSettings(
          accuracy: LocationAccuracy.high,
        ),
      );
      if (!mounted) return;
      final point = LatLng(pos.latitude, pos.longitude);
      setState(() => _gps = point);
      if (_mapReady) _mapController.move(point, 17);
    } catch (_) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Gagal mengambil lokasi GPS saat ini.')),
      );
    } finally {
      if (mounted) setState(() => _locating = false);
    }
  }

  Future<bool> _confirmOpenLocationSettings({
    required String title,
    required String message,
  }) async {
    final result = await showDialog<bool>(
      context: context,
      builder: (ctx) {
        return AlertDialog(
          title: Text(title),
          content: Text(message),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(ctx, false),
              child: const Text('Nanti'),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(ctx, true),
              child: const Text('Buka pengaturan'),
            ),
          ],
        );
      },
    );
    return result == true;
  }

  Future<void> _openAreaFilterSheet() async {
    final col = context.read<CollectorProvider>();
    await col.fetchCollectorAreas();
    if (!mounted) return;
    final picked = await showCollectorAreaFilterSheet(
      context,
      areas: col.collectorAreas,
      selectedArea: _areaFilter,
    );
    if (picked == null || !mounted) return;
    if (picked == _areaFilter) return;
    setState(() => _areaFilter = picked);
    _load();
  }

  Future<void> _openDetail(Map<String, dynamic> row) async {
    await showCollectorCustomerDetailSheet(
      context,
      row: row,
      onRefreshCustomers: () => _load(force: true),
    );
  }

  Future<void> _openNavigation(Map<String, dynamic> row) async {
    final lat = _coord(row['latitude']);
    final lng = _coord(row['longitude']);
    if (lat == null || lng == null) return;
    final uri = Uri.parse(
      'https://www.google.com/maps/dir/?api=1&destination=$lat,$lng',
    );
    final ok = await launchUrl(uri, mode: LaunchMode.externalApplication);
    if (!ok && mounted) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Tidak dapat membuka Google Maps.')),
      );
    }
  }

  void _onSearchChanged(String _) {
    _searchDebounce?.cancel();
    _searchDebounce = Timer(const Duration(milliseconds: 280), () {
      if (!mounted) return;
      setState(_rebuildVisibleRows);
      _fitToMarkers();
    });
  }

  @override
  Widget build(BuildContext context) {
    const bg = FieldCollectorColors.dashboardCanvas;
    final selected = _selected;

    return Theme(
      data: _theme,
      child: Scaffold(
        backgroundColor: bg,
        appBar: AppBar(
          automaticallyImplyLeading: !widget.embedded,
          backgroundColor: Colors.white,
          foregroundColor: FieldCollectorColors.primaryContainer,
          surfaceTintColor: Colors.transparent,
          elevation: 0,
          title: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Text(
                'Peta pelanggan',
                style: TextStyle(
                  fontWeight: FontWeight.w800,
                  fontSize: 18,
                  color: FieldCollectorColors.primaryContainer,
                ),
              ),
              Text(
                _areaFilter.isEmpty ? 'Semua wilayah' : _areaFilter,
                style: TextStyle(
                  fontSize: 12,
                  fontWeight: FontWeight.w600,
                  color: FieldCollectorColors.primaryContainer.withValues(
                    alpha: 0.72,
                  ),
                ),
              ),
            ],
          ),
          actions: [
            _appBarAction(
              tooltip: 'Filter wilayah',
              icon: Icons.tune_rounded,
              onTap: () => _openAreaFilterSheet(),
            ),
            _appBarAction(
              tooltip: 'Muat ulang',
              icon: Icons.refresh_rounded,
              onTap: _loading
                  ? null
                  : () {
                      _rowsCache.remove(_cacheKey());
                      _load(force: true);
                    },
            ),
            const SizedBox(width: 8),
          ],
        ),
        body: Column(
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 8, 12, 8),
              child: Row(
                children: [
                  Expanded(child: _searchField()),
                  const SizedBox(width: 8),
                  _statusDropdown(),
                ],
              ),
            ),
            Expanded(
              child: Stack(
                children: [
                  RepaintBoundary(
                    child: FlutterMap(
                      mapController: _mapController,
                      options: MapOptions(
                        initialCenter: _defaultCenter,
                        initialZoom: 14,
                        maxZoom: kSatelliteMapMaxZoom,
                        keepAlive: true,
                        onMapReady: () {
                          _mapReady = true;
                          _fitToMarkers();
                        },
                        onTap: (_, _) {
                          if (_ignoreNextMapTap) {
                            _ignoreNextMapTap = false;
                            return;
                          }
                          if (_selected != null) {
                            setState(() => _selected = null);
                          }
                        },
                      ),
                      children: [
                        const SatelliteTileLayer(),
                        CollectorHouseMarkerLayer(
                          markers: _houseMarkers,
                          selectedId: selected?['id']?.toString(),
                          onMarkerTap: (row) {
                            _ignoreNextMapTap = true;
                            setState(() => _selected = row);
                          },
                          onBackgroundTap: () {
                            if (_selected != null) {
                              setState(() => _selected = null);
                            }
                          },
                        ),
                        if (_gps != null)
                          MarkerLayer(
                            markers: [
                              Marker(
                                point: _gps!,
                                width: 22,
                                height: 22,
                                child: Container(
                                  decoration: BoxDecoration(
                                    color: const Color(0xFF1565C0),
                                    shape: BoxShape.circle,
                                    border: Border.all(
                                      color: Colors.white,
                                      width: 3,
                                    ),
                                  ),
                                ),
                              ),
                            ],
                          ),
                      ],
                    ),
                  ),
                  if (_loading)
                    const ColoredBox(
                      color: Color(0x66000000),
                      child: Center(
                        child: CircularProgressIndicator(color: Colors.white),
                      ),
                    ),
                  if (_error != null && !_loading)
                    Center(
                      child: Container(
                        margin: const EdgeInsets.all(24),
                        padding: const EdgeInsets.all(16),
                        decoration: BoxDecoration(
                          color: Colors.white,
                          borderRadius: BorderRadius.circular(12),
                        ),
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Text(_error!, textAlign: TextAlign.center),
                            TextButton(
                              onPressed: () => _load(force: true),
                              child: const Text('Coba lagi'),
                            ),
                          ],
                        ),
                      ),
                    ),
                  Positioned(
                    right: 14,
                    bottom: selected == null ? 92 : 214,
                    child: Column(
                      children: [
                        _mapFab(
                          icon: Icons.near_me_rounded,
                          label: 'Lokasi',
                          onTap: _locateMe,
                          busy: _locating,
                        ),
                        const SizedBox(height: 10),
                        _mapFab(
                          icon: Icons.zoom_out_map_rounded,
                          label: 'Semua',
                          onTap: _fitToMarkers,
                        ),
                      ],
                    ),
                  ),
                  Positioned(
                    left: 12,
                    right: 12,
                    bottom: 12,
                    child: selected == null
                        ? _summaryBar(_mappedCustomers.length, _untaggedCount)
                        : _selectedCard(selected),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  void _applyStatusFilter(String value) {
    if (_status == value) return;
    setState(() {
      _status = value;
      _selected = null;
    });
    _load();
  }

  Widget _searchField() {
    return SizedBox(
      height: 46,
      child: TextField(
        controller: _search,
        textInputAction: TextInputAction.search,
        style: const TextStyle(
          fontSize: 14,
          fontWeight: FontWeight.w600,
          color: FieldCollectorColors.onSurface,
        ),
        decoration: InputDecoration(
          hintText: 'Cari pelanggan…',
          hintStyle: TextStyle(
            fontSize: 13,
            fontWeight: FontWeight.w500,
            color: FieldCollectorColors.onSurfaceVariant.withValues(
              alpha: 0.72,
            ),
          ),
          prefixIcon: const Icon(Icons.search_rounded, size: 20),
          prefixIconConstraints: const BoxConstraints(
            minWidth: 40,
            minHeight: 46,
          ),
          suffixIcon: ValueListenableBuilder<TextEditingValue>(
            valueListenable: _search,
            builder: (context, value, _) {
              if (value.text.trim().isEmpty) {
                return const SizedBox.shrink();
              }
              return IconButton(
                tooltip: 'Hapus pencarian',
                visualDensity: VisualDensity.compact,
                onPressed: () {
                  _searchDebounce?.cancel();
                  _search.clear();
                  setState(_rebuildVisibleRows);
                  _fitToMarkers();
                },
                icon: const Icon(Icons.close_rounded, size: 18),
              );
            },
          ),
          filled: true,
          fillColor: Colors.white,
          isDense: true,
          contentPadding: const EdgeInsets.symmetric(
            horizontal: 4,
            vertical: 10,
          ),
          border: OutlineInputBorder(
            borderRadius: BorderRadius.circular(16),
            borderSide: BorderSide.none,
          ),
          enabledBorder: OutlineInputBorder(
            borderRadius: BorderRadius.circular(16),
            borderSide: BorderSide.none,
          ),
          focusedBorder: OutlineInputBorder(
            borderRadius: BorderRadius.circular(16),
            borderSide: BorderSide(
              color: FieldCollectorColors.primaryContainer.withValues(
                alpha: 0.28,
              ),
            ),
          ),
        ),
        onChanged: _onSearchChanged,
      ),
    );
  }

  Widget _statusDropdown() {
    final current = _statusOptionFor(_status);
    return PopupMenuButton<String>(
      tooltip: 'Filter status',
      offset: const Offset(0, 8),
      color: Colors.white,
      elevation: 8,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
      onSelected: _applyStatusFilter,
      itemBuilder: (context) {
        return [
          for (final option in _statusFilterOptions)
            PopupMenuItem<String>(
              value: option.value,
              height: 48,
              child: Row(
                children: [
                  _statusHouseBadge(option.color, size: 26),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      option.label,
                      style: TextStyle(
                        fontWeight: FontWeight.w700,
                        fontSize: 13,
                        color: option.color,
                      ),
                    ),
                  ),
                  if (_status == option.value)
                    Icon(Icons.check_rounded, size: 18, color: option.color),
                ],
              ),
            ),
        ];
      },
      child: Container(
        height: 46,
        padding: const EdgeInsets.fromLTRB(10, 0, 10, 0),
        decoration: BoxDecoration(
          color: Colors.white,
          borderRadius: BorderRadius.circular(16),
          border: Border.all(color: current.color.withValues(alpha: 0.22)),
          boxShadow: const [
            BoxShadow(
              color: Color(0x14001F3F),
              blurRadius: 12,
              offset: Offset(0, 4),
            ),
          ],
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            _statusHouseBadge(current.color, size: 24),
            const SizedBox(width: 8),
            ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 92),
              child: Text(
                current.label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  color: current.color,
                  fontWeight: FontWeight.w800,
                  fontSize: 12,
                ),
              ),
            ),
            Icon(Icons.expand_more_rounded, size: 20, color: current.color),
          ],
        ),
      ),
    );
  }

  Widget _statusHouseBadge(Color color, {double size = 24}) {
    return Container(
      width: size,
      height: size,
      decoration: BoxDecoration(
        color: color,
        shape: BoxShape.circle,
        border: Border.all(color: Colors.white, width: 1.6),
        boxShadow: const [
          BoxShadow(
            color: Color(0x33000000),
            blurRadius: 3,
            offset: Offset(0, 1),
          ),
        ],
      ),
      child: Icon(Icons.home_rounded, size: size * 0.54, color: Colors.white),
    );
  }

  Widget _appBarAction({
    required String tooltip,
    required IconData icon,
    required VoidCallback? onTap,
  }) {
    return Padding(
      padding: const EdgeInsets.only(left: 4),
      child: Tooltip(
        message: tooltip,
        child: Material(
          color: const Color(0xFFF1F5F9),
          borderRadius: BorderRadius.circular(14),
          child: InkWell(
            onTap: onTap,
            borderRadius: BorderRadius.circular(14),
            child: SizedBox(
              width: 42,
              height: 42,
              child: Icon(
                icon,
                size: 22,
                color: onTap == null
                    ? FieldCollectorColors.navInactive
                    : FieldCollectorColors.primaryContainer,
              ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _mapFab({
    required IconData icon,
    required String label,
    required VoidCallback onTap,
    bool busy = false,
  }) {
    return Material(
      color: Colors.white,
      elevation: 0,
      borderRadius: BorderRadius.circular(18),
      child: InkWell(
        onTap: busy ? null : onTap,
        borderRadius: BorderRadius.circular(18),
        child: Ink(
          width: 58,
          padding: const EdgeInsets.symmetric(vertical: 8),
          decoration: BoxDecoration(
            color: Colors.white,
            borderRadius: BorderRadius.circular(18),
            boxShadow: const [
              BoxShadow(
                color: Color(0x24001F3F),
                blurRadius: 16,
                offset: Offset(0, 6),
              ),
            ],
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              busy
                  ? const SizedBox(
                      width: 22,
                      height: 22,
                      child: CircularProgressIndicator(strokeWidth: 2.2),
                    )
                  : Icon(
                      icon,
                      size: 22,
                      color: FieldCollectorColors.primaryContainer,
                    ),
              const SizedBox(height: 3),
              Text(
                label,
                style: const TextStyle(
                  fontSize: 10,
                  fontWeight: FontWeight.w800,
                  color: FieldCollectorColors.primaryContainer,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _cardActionButton({
    required String label,
    required IconData icon,
    required bool filled,
    required VoidCallback onTap,
  }) {
    final fg = filled ? Colors.white : FieldCollectorColors.primaryContainer;
    return Material(
      color: filled
          ? FieldCollectorColors.primaryContainer
          : const Color(0xFFEFF4FB),
      borderRadius: BorderRadius.circular(14),
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(14),
        child: SizedBox(
          height: 46,
          child: Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              Icon(icon, size: 18, color: fg),
              const SizedBox(width: 6),
              Text(
                label,
                style: TextStyle(
                  color: fg,
                  fontWeight: FontWeight.w800,
                  fontSize: 14,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _summaryBar(int mapped, int untagged) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
      decoration: BoxDecoration(
        color: Colors.white.withValues(alpha: 0.96),
        borderRadius: BorderRadius.circular(18),
        boxShadow: const [
          BoxShadow(
            color: Color(0x1A001F3F),
            blurRadius: 16,
            offset: Offset(0, 6),
          ),
        ],
      ),
      child: Row(
        children: [
          const Icon(
            Icons.home_rounded,
            color: FieldCollectorColors.primaryContainer,
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Text(
              untagged == 0
                  ? '$mapped rumah di peta'
                  : '$mapped rumah di peta · $untagged belum ditag',
              style: const TextStyle(
                fontWeight: FontWeight.w700,
                fontSize: 13,
                color: FieldCollectorColors.onSurface,
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _selectedCard(Map<String, dynamic> row) {
    final name = row['name']?.toString() ?? 'Pelanggan';
    final addr = (row['address']?.toString() ?? '').trim();
    final price = _coerceNum(row['package_price'])?.round() ?? 0;
    final st = (row['status']?.toString() ?? '').toLowerCase();
    final badge = collectorPaymentBadgeFor(
      isIsolirAccount:
          st == 'suspended' ||
          st == 'suspend' ||
          st == 'isolir' ||
          st == 'isolated',
      isInactiveAccount: st == 'inactive' || st == 'nonaktif',
      paymentStatus: row['payment_status']?.toString() ?? '',
      lifetimePaymentStatus: row['lifetime_payment_status']?.toString(),
    );
    return Container(
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: FieldCollectorColors.outlineVariant),
        boxShadow: const [
          BoxShadow(
            color: Color(0x33000000),
            blurRadius: 12,
            offset: Offset(0, 4),
          ),
        ],
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  name,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(
                    fontWeight: FontWeight.w800,
                    fontSize: 16,
                    color: FieldCollectorColors.onSurface,
                  ),
                ),
              ),
              badge.buildPill(),
              Material(
                color: const Color(0xFFF1F5F9),
                borderRadius: BorderRadius.circular(12),
                child: InkWell(
                  onTap: () => setState(() => _selected = null),
                  borderRadius: BorderRadius.circular(12),
                  child: const SizedBox(
                    width: 34,
                    height: 34,
                    child: Icon(Icons.close_rounded, size: 18),
                  ),
                ),
              ),
            ],
          ),
          Text(
            addr.isEmpty ? 'Alamat belum diisi' : addr,
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(
              fontSize: 12,
              color: FieldCollectorColors.onSurfaceVariant,
            ),
          ),
          const SizedBox(height: 4),
          Text(
            _rupiah(price),
            style: const TextStyle(
              fontWeight: FontWeight.w800,
              color: FieldCollectorColors.primaryContainer,
            ),
          ),
          const SizedBox(height: 10),
          Row(
            children: [
              Expanded(
                child: _cardActionButton(
                  label: 'Navigasi',
                  icon: Icons.directions_rounded,
                  filled: false,
                  onTap: () => _openNavigation(row),
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: _cardActionButton(
                  label: 'Detail',
                  icon: Icons.person_rounded,
                  filled: true,
                  onTap: () => _openDetail(row),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}
