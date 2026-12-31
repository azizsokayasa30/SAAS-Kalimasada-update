import 'dart:async' show unawaited;
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart'
    show ChangeNotifier, compute, debugPrint, kDebugMode;
import 'package:path_provider/path_provider.dart';
import '../services/api_client.dart';

class CollectorProvider extends ChangeNotifier {
  /// Ditambah dari luar (tombol sync) agar tab Pelanggan memuat ulang dengan filter chip saat ini.
  int customersReloadNonce = 0;

  Map<String, dynamic>? _overview;
  List<dynamic> _customers = [];
  Map<String, dynamic>? _settlement;
  Map<String, dynamic>? _me;
  List<Map<String, dynamic>> _collectorAreas = [];

  /// Query terakhir yang sukses untuk daftar pelanggan (sinkron tab / strip ringkasan).
  String _lastCustomersFetchStatus = '';
  String _lastCustomersFetchArea = '';
  String _lastCustomersFetchQ = '';

  String? _overviewError;
  String? _customersError;
  String? _settlementError;
  String? _meError;

  bool _overviewLoading = false;
  bool _customersLoading = false;
  bool _settlementLoading = false;
  bool _meLoading = false;

  /// Periode aktif (dashboard) — dipakai overview, pelanggan, dan setoran.
  int? _overviewMonth;
  int? _overviewYear;

  DateTime? _overviewFetchedAt;
  String? _overviewFetchedKey;
  bool _collectorAreasLoaded = false;

  /// Hanya respons dari request terakhir yang boleh mengganti daftar pelanggan.
  int _customersRequestId = 0;
  final Map<String, List<dynamic>> _customersCache = {};
  List<dynamic>? _customerPool;
  String? _customerPoolKey;
  final Map<String, List<dynamic>> _ledgerFilterCache = {};
  String _pendingCustomersStatus = '';
  String _pendingCustomersQ = '';
  String _pendingCustomersArea = '';

  final Map<String, Map<String, dynamic>> _overviewCache = {};

  /// Request yang sedang berjalan per kunci; pemanggil kedua menunggu future yang sama.
  final Map<String, Future<void>> _inflight = {};

  /// Pemilik cache overview di disk (tenant + user) agar tidak tertukar antar akun.
  String? _diskCacheOwner;

  Future<void> _once(
    String key,
    Future<void> Function() run, {
    bool reuse = true,
  }) {
    final existing = _inflight[key];
    if (reuse && existing != null) return existing;
    late final Future<void> future;
    future = run().whenComplete(() {
      if (identical(_inflight[key], future)) _inflight.remove(key);
    });
    _inflight[key] = future;
    return future;
  }

  Map<String, dynamic>? get overview => _overview;
  List<dynamic> get customers => _customers;
  Map<String, dynamic>? get settlement => _settlement;
  Map<String, dynamic>? get me => _me;
  List<Map<String, dynamic>> get collectorAreas => _collectorAreas;
  String get lastCustomersFetchStatus => _lastCustomersFetchStatus;
  String get lastCustomersFetchArea => _lastCustomersFetchArea;
  String get lastCustomersFetchQ => _lastCustomersFetchQ;

  String? get overviewError => _overviewError;
  String? get customersError => _customersError;
  String? get settlementError => _settlementError;
  String? get meError => _meError;

  bool get overviewLoading => _overviewLoading;
  bool get customersLoading => _customersLoading;
  bool get settlementLoading => _settlementLoading;
  bool get meLoading => _meLoading;

  int? get overviewMonth => _overviewMonth;
  int? get overviewYear => _overviewYear;

  /// Bersihkan cache kolektor saat logout (cegah data tenant lain).
  void clear() {
    customersReloadNonce++;
    _overview = null;
    _customers = [];
    _settlement = null;
    _me = null;
    _collectorAreas = [];
    _lastCustomersFetchStatus = '';
    _lastCustomersFetchArea = '';
    _lastCustomersFetchQ = '';
    _overviewError = null;
    _customersError = null;
    _settlementError = null;
    _meError = null;
    _overviewLoading = false;
    _customersLoading = false;
    _settlementLoading = false;
    _meLoading = false;
    _overviewMonth = null;
    _overviewYear = null;
    _overviewFetchedAt = null;
    _overviewFetchedKey = null;
    _collectorAreasLoaded = false;
    _customersRequestId++;
    _customersCache.clear();
    _customerPool = null;
    _customerPoolKey = null;
    _ledgerFilterCache.clear();
    _pendingCustomersStatus = '';
    _pendingCustomersQ = '';
    _pendingCustomersArea = '';
    _overviewCache.clear();
    _inflight.clear();
    _diskCacheOwner = null;
    unawaited(_deleteDiskOverview());
    unawaited(_deleteDiskCustomers());
    notifyListeners();
  }

  Future<File> _diskOverviewFile() async {
    final dir = await getApplicationSupportDirectory();
    return File('${dir.path}/collector_overview_cache.json');
  }

  Future<File> _diskCustomersFile() async {
    final dir = await getApplicationSupportDirectory();
    return File('${dir.path}/collector_customers_cache.json');
  }

  Future<void> _deleteDiskOverview() async {
    try {
      final f = await _diskOverviewFile();
      if (await f.exists()) await f.delete();
    } catch (_) {}
  }

  Future<void> _deleteDiskCustomers() async {
    try {
      final f = await _diskCustomersFile();
      if (await f.exists()) await f.delete();
    } catch (_) {}
  }

  Future<void> _saveDiskOverview(int? month, int? year) async {
    final owner = _diskCacheOwner;
    final data = _overview;
    if (owner == null || data == null) return;
    try {
      final f = await _diskOverviewFile();
      await f.writeAsString(
        jsonEncode({
          'owner': owner,
          'month': month,
          'year': year,
          'data': data,
        }),
      );
    } catch (_) {}
  }

  /// Tampilkan overview terakhir dari disk selagi request ke server berjalan.
  Future<void> restoreOverviewFromDisk({
    required String owner,
    required int month,
    required int year,
  }) async {
    _diskCacheOwner = owner;
    try {
      final f = await _diskOverviewFile();
      if (!await f.exists()) return;
      final decoded = jsonDecode(await f.readAsString());
      if (decoded is! Map ||
          decoded['owner'] != owner ||
          decoded['month'] != month ||
          decoded['year'] != year ||
          decoded['data'] is! Map) {
        return;
      }
      if (_overview != null) return;
      _overview = Map<String, dynamic>.from(decoded['data'] as Map);
      _overviewCache['$month/$year'] = _overview!;
      _overviewMonth ??= month;
      _overviewYear ??= year;
      notifyListeners();
    } catch (_) {}
  }

  Future<void> _saveDiskCustomers(String period, List<dynamic> rows) async {
    final owner = _diskCacheOwner;
    if (owner == null) return;
    try {
      final encoded = await compute(_encodeCustomersCache, <String, dynamic>{
        'owner': owner,
        'period': period,
        'data': rows,
      });
      final f = await _diskCustomersFile();
      await f.writeAsString(encoded);
    } catch (_) {}
  }

  /// Tampilkan daftar pelanggan terakhir dari disk selagi request ke server berjalan.
  Future<void> restoreCustomersFromDisk({
    required String owner,
    required int month,
    required int year,
  }) async {
    _diskCacheOwner = owner;
    if (_customerPool != null) return;
    try {
      final f = await _diskCustomersFile();
      if (!await f.exists()) return;
      final raw = await f.readAsString();
      if (raw.isEmpty) return;
      final decoded = raw.length > 24000
          ? await compute(_decodeCustomersCache, raw)
          : _decodeCustomersCache(raw);
      final period = _periodQueryParts(month: month, year: year).join('&');
      if (decoded['owner'] != owner || decoded['period'] != period) return;
      final data = decoded['data'];
      if (data is! List || data.isEmpty) return;
      if (_customerPool != null) return;
      _customerPool = _normalizeCustomerRows(data);
      _customerPoolKey = period;
      _overviewMonth ??= month;
      _overviewYear ??= year;
      _applyCustomerPoolFilter(notify: false);
      _customersLoading = false;
      notifyListeners();
    } catch (_) {}
  }

  List<String> _periodQueryParts({int? month, int? year}) {
    final m = month ?? _overviewMonth;
    final y = year ?? _overviewYear;
    final q = <String>[];
    if (m != null) q.add(m == 0 ? 'month=all' : 'month=$m');
    if (y != null) q.add('year=$y');
    return q;
  }

  Future<void> setPeriodAndRefresh({
    required int month,
    required int year,
  }) async {
    _overviewMonth = month;
    _overviewYear = year;
    notifyListeners();
    // Dashboard dulu; setoran & pelanggan menyusul supaya tidak berebut server.
    await fetchOverview(month: month, year: year);
    unawaited(
      Future.wait([
        fetchSettlement(month: month, year: year),
        fetchCustomers(
          status: _lastCustomersFetchStatus,
          q: _lastCustomersFetchQ,
          area: _lastCustomersFetchArea,
          month: month,
          year: year,
        ),
      ]),
    );
  }

  Future<void> fetchOverview({int? month, int? year}) {
    final m = month ?? _overviewMonth;
    final y = year ?? _overviewYear;
    return _once('overview|$m/$y', () => _fetchOverview(m, y));
  }

  Future<void> _fetchOverview(int? m, int? y) async {
    final cached = _overviewCache['$m/$y'];
    if (cached != null && _overviewFetchedKey != '$m/$y') {
      _overview = cached;
    }
    _overviewLoading = true;
    _overviewError = null;
    notifyListeners();
    try {
      final q = _periodQueryParts(month: m, year: y);
      final path =
          '/api/mobile-adapter/collector/overview${q.isEmpty ? '' : '?${q.join('&')}'}';
      final r = await ApiClient.get(path);
      final body = ApiClient.decodeJsonObject(
        r,
        debugLabel: 'collector/overview',
      );
      // Periode sudah diganti selama request berjalan: simpan ke cache saja.
      final stale =
          _overviewMonth != null && (m != _overviewMonth || y != _overviewYear);
      if (r.statusCode == 200 && body['success'] == true) {
        final data = Map<String, dynamic>.from(body['data'] as Map);
        _overviewCache['$m/$y'] = data;
        if (!stale) {
          _overview = data;
          _overviewMonth = m;
          _overviewYear = y;
          _overviewFetchedAt = DateTime.now();
          _overviewFetchedKey = '$m/$y';
          unawaited(_saveDiskOverview(m, y));
        }
      } else if (!stale) {
        _overviewError = body['message']?.toString() ?? 'Gagal memuat';
      }
    } catch (e) {
      final stale =
          _overviewMonth != null && (m != _overviewMonth || y != _overviewYear);
      if (!stale) _overviewError = e.toString();
    } finally {
      _overviewLoading = _inflight.keys.any(
        (k) => k.startsWith('overview|') && k != 'overview|$m/$y',
      );
      notifyListeners();
    }
  }

  /// Muat ulang overview hanya jika periode berubah atau data sudah lebih dari [maxAge].
  Future<void> refreshOverviewIfStale({
    int? month,
    int? year,
    Duration maxAge = const Duration(seconds: 60),
  }) async {
    if (_overviewLoading) return;
    final key = '${month ?? _overviewMonth}/${year ?? _overviewYear}';
    final at = _overviewFetchedAt;
    if (_overview != null &&
        at != null &&
        _overviewFetchedKey == key &&
        DateTime.now().difference(at) < maxAge) {
      return;
    }
    await fetchOverview(month: month, year: year);
  }

  Future<void> fetchCollectorAreas({bool force = false}) async {
    if (_collectorAreasLoaded && !force) return;
    try {
      final r = await ApiClient.get('/api/mobile-adapter/collector/areas');
      final body = ApiClient.decodeJsonObject(r, debugLabel: 'collector/areas');
      if (r.statusCode == 200 && body['success'] == true) {
        final raw = body['data'];
        if (raw is List) {
          _collectorAreas = raw
              .map((e) => Map<String, dynamic>.from(e as Map))
              .toList();
        } else {
          _collectorAreas = [];
        }
        _collectorAreasLoaded = true;
      } else {
        _collectorAreas = [];
      }
    } catch (_) {
      _collectorAreas = [];
    }
    notifyListeners();
  }

  Future<void> fetchCustomers({
    String status = '',
    String q = '',
    String area = '',
    int? month,
    int? year,
    bool force = false,
  }) {
    final period = _periodQueryParts(month: month, year: year).join('&');
    _pendingCustomersStatus = status;
    _pendingCustomersQ = q.trim();
    _pendingCustomersArea = area.trim();
    final poolReady =
        !force && _customerPool != null && _customerPoolKey == period;
    if (poolReady && !_needsLedgerFilter(status)) {
      _applyCustomerPoolFilter();
      return Future<void>.value();
    }
    if (poolReady && _needsLedgerFilter(status)) {
      final cached = _ledgerFilterCache[_ledgerCacheKey(period, status)];
      if (cached != null && !force) {
        _customers = _filterRows(
          _rowsForLedgerStatus(status, cached),
          q: q.trim(),
          area: area.trim(),
        );
        _lastCustomersFetchStatus = status;
        _lastCustomersFetchQ = q.trim();
        _lastCustomersFetchArea = area.trim();
        _customersLoading = false;
        notifyListeners();
        return Future<void>.value();
      }
      _customers = [];
      _customersLoading = true;
      _customersError = null;
      notifyListeners();
      return _once(
        'customers-ledger|$period|$status',
        () => _fetchLedgerFilter(period, status, silent: true),
      ).then((_) {
        if (_pendingCustomersStatus != status) return;
        final rows = _ledgerFilterCache[_ledgerCacheKey(period, status)];
        if (rows == null) return;
        _customers = _filterRows(
          _rowsForLedgerStatus(status, rows),
          q: _pendingCustomersQ,
          area: _pendingCustomersArea,
        );
        _lastCustomersFetchStatus = status;
        _lastCustomersFetchQ = _pendingCustomersQ;
        _lastCustomersFetchArea = _pendingCustomersArea;
        _customersLoading = false;
        notifyListeners();
      });
    }

    // Satu request pool per periode: tap tab Pelanggan dan sync awal tidak boleh dobel.
    return _once(
      'customers-pool|$period',
      () => _fetchCustomerPool(period, force: force),
      reuse: true,
    );
  }

  bool _needsLedgerFilter(String status) =>
      status == 'isolir' || status == 'nonaktif' || status == 'inactive';

  String _ledgerCacheKey(String period, String status) => '$period|$status';

  Future<void> _fetchCustomerPool(String period, {bool force = false}) async {
    final requestId = ++_customersRequestId;
    final hasPool = _customerPool != null && _customerPoolKey == period;
    if (hasPool) {
      _applyCustomerPoolFilter(notify: false);
    } else {
      _customers = [];
    }
    _customersLoading = !hasPool;
    _customersError = null;
    notifyListeners();
    try {
      final path =
          '/api/mobile-adapter/collector/customers${period.isEmpty ? '' : '?$period'}';
      final r = await ApiClient.get(path);
      if (requestId != _customersRequestId) return;
      final body = await ApiClient.decodeJsonObjectAsync(
        r,
        debugLabel: 'collector/customers',
      );
      if (r.statusCode == 200 && body['success'] == true) {
        final raw = body['data'];
        if (raw is List) {
          _customerPool = _normalizeCustomerRows(raw);
          _customerPoolKey = period;
          _customersCache.clear();
          if (force) _ledgerFilterCache.clear();
          unawaited(_saveDiskCustomers(period, _customerPool!));
          if (_needsLedgerFilter(_pendingCustomersStatus)) {
            await _fetchLedgerFilter(
              period,
              _pendingCustomersStatus,
              requestId: requestId,
            );
            return;
          }
          _applyCustomerPoolFilter(notify: false);
          unawaited(_prefetchLedgerFiltersLater(period, requestId));
        } else {
          _customers = [];
          _customersError = 'Format data pelanggan tidak valid (bukan array).';
        }
      } else {
        _customersError = body['message']?.toString() ?? 'Gagal memuat';
      }
    } catch (e) {
      if (requestId != _customersRequestId) return;
      _customersError = e.toString();
    } finally {
      if (requestId == _customersRequestId) {
        _customersLoading = false;
        notifyListeners();
      }
    }
  }

  Future<void> _prefetchLedgerFiltersLater(String period, int requestId) async {
    await Future<void>.delayed(const Duration(milliseconds: 1600));
    if (requestId != _customersRequestId) return;
    if (_customerPoolKey != period) return;
    await _prefetchLedgerFilters(period);
  }

  Future<void> _prefetchLedgerFilters(String period) async {
    await Future.wait([
      _once(
        'customers-ledger|$period|isolir',
        () => _fetchLedgerFilter(period, 'isolir', silent: true),
      ),
      _once(
        'customers-ledger|$period|nonaktif',
        () => _fetchLedgerFilter(period, 'nonaktif', silent: true),
      ),
    ]);
  }

  Future<void> _fetchLedgerFilter(
    String period,
    String status, {
    int? requestId,
    bool silent = false,
  }) async {
    final key = _ledgerCacheKey(period, status);
    if (!silent) {
      final cached = _ledgerFilterCache[key];
      if (cached != null) {
        _customers = _filterRows(
          _rowsForLedgerStatus(status, cached),
          q: _pendingCustomersQ,
          area: _pendingCustomersArea,
        );
        _customersLoading = false;
        notifyListeners();
        return;
      }
      _customersLoading = _customers.isEmpty;
      notifyListeners();
    }
    try {
      final params = <String>['status=${Uri.encodeComponent(status)}'];
      if (period.isNotEmpty) params.add(period);
      final r = await ApiClient.get(
        '/api/mobile-adapter/collector/customers?${params.join('&')}',
      );
      if (requestId != null && requestId != _customersRequestId) return;
      final body = await ApiClient.decodeJsonObjectAsync(
        r,
        debugLabel: 'collector/customers',
      );
      if (r.statusCode == 200 && body['success'] == true && body['data'] is List) {
        final rows = _normalizeCustomerRows(body['data'] as List);
        _ledgerFilterCache[key] = rows;
        if (!silent && _pendingCustomersStatus == status) {
          _customers = _filterRows(
            _rowsForLedgerStatus(status, rows),
            q: _pendingCustomersQ,
            area: _pendingCustomersArea,
          );
          _lastCustomersFetchStatus = status;
          _lastCustomersFetchQ = _pendingCustomersQ;
          _lastCustomersFetchArea = _pendingCustomersArea;
        }
      } else if (!silent) {
        _customersError = body['message']?.toString() ?? 'Gagal memuat';
      }
    } catch (e) {
      if (!silent) _customersError = e.toString();
    } finally {
      if (!silent && (requestId == null || requestId == _customersRequestId)) {
        _customersLoading = false;
        notifyListeners();
      }
    }
  }

  /// Tab Isolir server hanya isi ledger bulan ini. Pelanggan yang statusnya
  /// masih isolir, tetapi tercatat di bulan lain, tetap harus muncul di tab
  /// Isolir supaya tidak nyasar ke tab lain atau hilang dari filter.
  List<dynamic> _rowsForLedgerStatus(String status, List<dynamic> rows) {
    if (status != 'isolir') return rows;
    final seen = <String>{};
    final merged = <dynamic>[];
    void add(dynamic raw) {
      final row = _asCustomerRow(raw);
      if (row == null) return;
      final id = row['id']?.toString() ?? '';
      if (id.isEmpty || !seen.add(id)) return;
      merged.add(row);
    }

    for (final raw in rows) {
      add(raw);
    }
    for (final raw in _customerPool ?? const []) {
      final row = _asCustomerRow(raw);
      if (row == null) continue;
      if (_customerMatchesFilter(row, status: 'isolir', q: '', area: '')) {
        add(row);
      }
    }
    merged.sort((a, b) {
      final an =
          (a is Map ? a['name'] : null)?.toString().toLowerCase() ?? '';
      final bn =
          (b is Map ? b['name'] : null)?.toString().toLowerCase() ?? '';
      return an.compareTo(bn);
    });
    return merged;
  }

  List<dynamic> _filterRows(
    List<dynamic> rows, {
    required String q,
    required String area,
  }) {
    return rows.where((raw) {
      final row = _asCustomerRow(raw);
      if (row == null) return false;
      if (area.isNotEmpty) {
        final rowArea = (row['area']?.toString() ?? '').trim().toLowerCase();
        if (rowArea != area.toLowerCase()) return false;
      }
      if (q.isNotEmpty && !_customerMatchesQuery(row, q.toLowerCase())) {
        return false;
      }
      return true;
    }).toList();
  }

  List<Map<String, dynamic>> _normalizeCustomerRows(List raw) {
    final out = <Map<String, dynamic>>[];
    for (final e in raw) {
      final row = _asCustomerRow(e);
      if (row != null) out.add(row);
    }
    return out;
  }

  Map<String, dynamic>? _asCustomerRow(dynamic raw) {
    if (raw is Map<String, dynamic>) return raw;
    if (raw is Map) return Map<String, dynamic>.from(raw);
    return null;
  }

  void _applyCustomerPoolFilter({bool notify = true}) {
    final pool = _customerPool ?? const [];
    _customers = pool.where((raw) {
      final row = _asCustomerRow(raw);
      return row != null &&
          _customerMatchesFilter(
            row,
            status: _pendingCustomersStatus,
            q: _pendingCustomersQ,
            area: _pendingCustomersArea,
          );
    }).toList();
    _lastCustomersFetchStatus = _pendingCustomersStatus;
    _lastCustomersFetchQ = _pendingCustomersQ;
    _lastCustomersFetchArea = _pendingCustomersArea;
    if (kDebugMode) {
      debugPrint(
        '[collector/customers] status=$_pendingCustomersStatus '
        'area="$_pendingCustomersArea" q="$_pendingCustomersQ" → ${_customers.length} baris',
      );
    }
    if (notify) notifyListeners();
  }

  bool _customerMatchesFilter(
    Map<String, dynamic> row, {
    required String status,
    required String q,
    required String area,
  }) {
    if (area.isNotEmpty) {
      final rowArea = (row['area']?.toString() ?? '').trim().toLowerCase();
      if (rowArea != area.toLowerCase()) return false;
    }
    if (q.isNotEmpty && !_customerMatchesQuery(row, q.toLowerCase())) {
      return false;
    }

    final st = (row['status']?.toString() ?? '').trim().toLowerCase();
    final pay = (row['payment_status']?.toString() ?? '').trim().toLowerCase();
    final life =
        (row['lifetime_payment_status']?.toString() ?? pay).trim().toLowerCase();
    final inactive = st == 'inactive' || st == 'nonaktif';
    final isolir =
        st == 'suspended' ||
        st == 'suspend' ||
        st == 'isolir' ||
        st == 'isolated' ||
        st.contains('isolir');
    final baru = !inactive && !isolir && life == 'no_invoice';

    switch (status) {
      case 'isolir':
        if (inactive || !isolir) return false;
        if (life == 'paid' && pay != 'unpaid' && pay != 'overdue') return false;
        return true;
      case 'nonaktif':
      case 'inactive':
        return inactive;
      case 'baru':
        return baru;
      case 'unpaid':
        return !inactive &&
            !isolir &&
            !baru &&
            (pay == 'unpaid' || pay == 'overdue');
      case 'paid':
        return !inactive && pay == 'paid';
      default:
        return true;
    }
  }

  bool _customerMatchesQuery(Map<String, dynamic> row, String q) {
    final hay = [
      row['name'],
      row['customer_id'],
      row['username'],
      row['id'],
      row['address'],
      row['phone'],
      row['area'],
    ].map((v) => v?.toString().toLowerCase() ?? '').join(' ');
    return hay.contains(q);
  }

  Future<void> fetchSettlement({int? month, int? year}) {
    final m = month ?? _overviewMonth;
    final y = year ?? _overviewYear;
    return _once('settlement|$m/$y', () => _fetchSettlement(m, y));
  }

  Future<void> _fetchSettlement(int? month, int? year) async {
    _settlementLoading = true;
    _settlementError = null;
    notifyListeners();
    try {
      final q = _periodQueryParts(month: month, year: year);
      final path =
          '/api/mobile-adapter/collector/settlement${q.isEmpty ? '' : '?${q.join('&')}'}';
      final r = await ApiClient.get(path);
      final body = ApiClient.decodeJsonObject(
        r,
        debugLabel: 'collector/settlement',
      );
      if (r.statusCode == 200 && body['success'] == true) {
        _settlement = Map<String, dynamic>.from(body['data'] as Map);
      } else {
        _settlementError = body['message']?.toString() ?? 'Gagal memuat';
      }
    } catch (e) {
      _settlementError = e.toString();
    } finally {
      _settlementLoading = false;
      notifyListeners();
    }
  }

  void bumpCustomersReload() {
    customersReloadNonce++;
    _overviewFetchedAt = null;
    _customersCache.clear();
    _customerPool = null;
    _customerPoolKey = null;
    _ledgerFilterCache.clear();
    notifyListeners();
  }

  /// Isolir manual (suspend layanan) untuk pelanggan di wilayah kolektor.
  Future<String?> collectorIsolirCustomer(
    int customerId, {
    String reason = 'Isolir manual oleh kolektor (peringatan)',
  }) async {
    try {
      final r = await ApiClient.post(
        '/api/mobile-adapter/collector/customer-isolir/$customerId',
        {'reason': reason},
      );
      final body = ApiClient.decodeJsonObject(
        r,
        debugLabel: 'collector/customer-isolir',
      );
      if (r.statusCode == 200 && body['success'] == true) {
        bumpCustomersReload();
        return null;
      }
      return body['message']?.toString() ?? 'Gagal isolir';
    } catch (e) {
      return e.toString();
    }
  }

  /// Riwayat faktur tahun kalender berjalan (paid & unpaid) untuk detail pelanggan.
  Future<List<Map<String, dynamic>>> fetchCustomerInvoiceHistory(
    int customerId,
  ) async {
    try {
      final r = await ApiClient.get(
        '/api/mobile-adapter/collector/customer-invoice-history/$customerId',
      );
      final body = ApiClient.decodeJsonObject(
        r,
        debugLabel: 'collector/customer-invoice-history',
      );
      if (r.statusCode == 200 && body['success'] == true) {
        final raw = body['data'];
        if (raw is List) {
          return raw
              .map((e) {
                if (e is Map) return Map<String, dynamic>.from(e);
                return <String, dynamic>{};
              })
              .where((m) => m.isNotEmpty)
              .toList();
        }
      }
    } catch (_) {}
    return [];
  }

  /// Kalender tagihan dari bulan ini s/d akhir 2027.
  Future<Map<String, dynamic>?> fetchCustomerBillingCalendar(
    int customerId, {
    int endYear = 2027,
  }) async {
    try {
      final r = await ApiClient.get(
        '/api/mobile-adapter/collector/customer-billing-calendar/$customerId?end_year=$endYear',
      );
      if (r.statusCode != 200 || r.bodyBytes.isEmpty) {
        if (kDebugMode) {
          debugPrint(
            'collector/customer-billing-calendar HTTP ${r.statusCode} '
            'bytes=${r.bodyBytes.length}',
          );
        }
        return null;
      }
      final body = ApiClient.decodeJsonObject(
        r,
        debugLabel: 'collector/customer-billing-calendar',
      );
      if (ApiClient.jsonSuccess(body['success']) && body['data'] is Map) {
        return Map<String, dynamic>.from(body['data'] as Map);
      }
      if (kDebugMode) {
        debugPrint(
          'collector/customer-billing-calendar bad payload: '
          'success=${body['success']} keys=${body.keys.toList()}',
        );
      }
    } catch (e) {
      if (kDebugMode) {
        debugPrint('collector/customer-billing-calendar error: $e');
      }
    }
    return null;
  }

  /// Pastikan invoice bulan tertentu ada (buat otomatis bila belum).
  Future<({Map<String, dynamic>? data, String? error})> ensureMonthInvoice(
    int customerId, {
    required int year,
    required int month,
  }) async {
    try {
      final r = await ApiClient.post(
        '/api/mobile-adapter/collector/customer-ensure-month-invoice/$customerId',
        {'year': year, 'month': month},
      );
      final body = ApiClient.decodeJsonObject(
        r,
        debugLabel: 'collector/customer-ensure-month-invoice',
      );
      if (r.statusCode >= 200 &&
          r.statusCode < 300 &&
          body['success'] == true &&
          body['data'] is Map) {
        return (
          data: Map<String, dynamic>.from(body['data'] as Map),
          error: null,
        );
      }
      return (
        data: null,
        error: body['message']?.toString() ?? 'Gagal menyiapkan tagihan',
      );
    } catch (e) {
      return (data: null, error: e.toString());
    }
  }

  /// Buat/ambil N invoice bulanan agar kode langsung tampil di layar bayar.
  Future<({Map<String, dynamic>? data, String? error})> ensurePrepaidInvoices(
    int customerId, {
    required int months,
    int? startYear,
    int? startMonth,
  }) async {
    try {
      final bodyReq = <String, dynamic>{
        'months': months,
        if (startYear != null) 'start_year': startYear,
        if (startMonth != null) 'start_month': startMonth,
      };
      final r = await ApiClient.post(
        '/api/mobile-adapter/collector/customer-ensure-prepaid-invoices/$customerId',
        bodyReq,
      );
      final body = ApiClient.decodeJsonObject(
        r,
        debugLabel: 'collector/customer-ensure-prepaid-invoices',
      );
      if (r.statusCode >= 200 &&
          r.statusCode < 300 &&
          body['success'] == true &&
          body['data'] is Map) {
        return (
          data: Map<String, dynamic>.from(body['data'] as Map),
          error: null,
        );
      }
      return (
        data: null,
        error: body['message']?.toString() ?? 'Gagal menyiapkan tagihan',
      );
    } catch (e) {
      return (data: null, error: e.toString());
    }
  }

  /// Sesi PPP online/offline — selaras dengan /admin/mikrotik (RADIUS atau Mikrotik).
  Future<Map<String, dynamic>> fetchCustomerPppSession(int customerId) async {
    try {
      final r = await ApiClient.get(
        '/api/mobile-adapter/collector/customer-ppp-session/$customerId',
      );
      final body = ApiClient.decodeJsonObject(
        r,
        debugLabel: 'collector/customer-ppp-session',
      );
      if (r.statusCode == 200 &&
          body['success'] == true &&
          body['data'] is Map) {
        return Map<String, dynamic>.from(body['data'] as Map);
      }
    } catch (_) {}
    return {};
  }

  /// Tagihan belum lunas untuk pelanggan (kolektor yang sama wilayah).
  Future<List<Map<String, dynamic>>> fetchCustomerInvoices(
    int customerId,
  ) async {
    try {
      final r = await ApiClient.get(
        '/api/mobile-adapter/collector/customer-invoices/$customerId',
      );
      final body = ApiClient.decodeJsonObject(
        r,
        debugLabel: 'collector/customer-invoices',
      );
      if (r.statusCode == 200 && body['success'] == true) {
        final raw = body['data'];
        if (raw is List) {
          return raw
              .map((e) {
                if (e is Map) return Map<String, dynamic>.from(e);
                return <String, dynamic>{};
              })
              .where((m) => m.isNotEmpty)
              .toList();
        }
      }
    } catch (_) {
      /* caller shows empty / message */
    }
    return [];
  }

  Future<void> fetchMe() => _once('me', _fetchMe);

  Future<void> _fetchMe() async {
    _meLoading = true;
    _meError = null;
    notifyListeners();
    try {
      final r = await ApiClient.get('/api/mobile-adapter/collector/me');
      final body = ApiClient.decodeJsonObject(r, debugLabel: 'collector/me');
      if (r.statusCode == 200 && body['success'] == true) {
        _me = Map<String, dynamic>.from(body['data'] as Map);
      } else {
        _meError = body['message']?.toString() ?? 'Gagal memuat';
      }
    } catch (e) {
      _meError = e.toString();
    } finally {
      _meLoading = false;
      notifyListeners();
    }
  }

  /// Upload foto profil kolektor (JPEG/PNG base64) ke backend.
  Future<String?> updateCollectorPhotoBase64(String photoBase64) async {
    final payload = photoBase64.trim();
    if (payload.isEmpty) return 'Foto wajib diisi';
    try {
      final r = await ApiClient.post('/api/mobile-adapter/collector/me/photo', {
        'photo_base64': payload,
      });
      final body = ApiClient.decodeJsonObject(
        r,
        debugLabel: 'collector/me/photo',
      );
      if (r.statusCode == 200 && body['success'] == true) {
        final photoUrl = body['data'] is Map
            ? (body['data'] as Map)['photo_url']?.toString()
            : null;
        if (photoUrl != null && photoUrl.trim().isNotEmpty && _me != null) {
          _me = {..._me!, 'photo_url': photoUrl};
          notifyListeners();
        }
        await _once('me', _fetchMe, reuse: false);
        return null;
      }
      return body['message']?.toString() ?? 'Gagal mengunggah foto';
    } catch (e) {
      return e.toString();
    }
  }

  /// Perbarui nomor HP pelanggan di wilayah kolektor.
  Future<String?> updateCustomerPhone(int customerId, String phone) async {
    try {
      final r = await ApiClient.patch(
        '/api/mobile-adapter/collector/customers/$customerId/phone',
        {'phone': phone},
      );
      final body = ApiClient.decodeJsonObject(
        r,
        debugLabel: 'collector/customers/phone',
      );
      if (r.statusCode == 200 && body['success'] == true) {
        bumpCustomersReload();
        return null;
      }
      return body['message']?.toString() ?? 'Gagal menyimpan nomor HP';
    } catch (e) {
      return e.toString();
    }
  }

  /// Ubah jatuh tempo tagihan belum lunas.
  Future<String?> updateInvoiceDueDate(
    int customerId,
    int invoiceId,
    String dueDateYmd,
  ) async {
    try {
      final r = await ApiClient.patch(
        '/api/mobile-adapter/collector/customers/$customerId/invoices/$invoiceId/due-date',
        {'due_date': dueDateYmd},
      );
      final body = ApiClient.decodeJsonObject(
        r,
        debugLabel: 'collector/customers/due-date',
      );
      if (r.statusCode == 200 && body['success'] == true) {
        return null;
      }
      return body['message']?.toString() ?? 'Gagal menyimpan jatuh tempo';
    } catch (e) {
      return e.toString();
    }
  }

  /// Simpan nama, alamat, email, nomor HP kolektor (Bearer).
  Future<String?> updateCollectorProfile({
    required String name,
    required String phone,
    String? email,
    String? address,
  }) async {
    try {
      final r = await ApiClient.put('/api/mobile-adapter/collector/me', {
        'name': name,
        'phone': phone,
        'email': email ?? '',
        'address': address ?? '',
      });
      final body = ApiClient.decodeJsonObject(
        r,
        debugLabel: 'collector/me/update',
      );
      if (r.statusCode == 200 && body['success'] == true) {
        await _once('me', _fetchMe, reuse: false);
        return null;
      }
      return body['message']?.toString() ?? 'Gagal menyimpan';
    } catch (e) {
      return e.toString();
    }
  }
}

String _encodeCustomersCache(Map<String, dynamic> payload) => jsonEncode(payload);

Map<String, dynamic> _decodeCustomersCache(String raw) {
  final decoded = jsonDecode(raw);
  if (decoded is Map<String, dynamic>) return decoded;
  if (decoded is Map) return Map<String, dynamic>.from(decoded);
  return <String, dynamic>{};
}
