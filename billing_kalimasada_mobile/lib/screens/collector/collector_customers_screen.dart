import 'dart:async';

import 'package:flutter/material.dart';
import 'package:intl/intl.dart';
import 'package:provider/provider.dart';
import '../../store/collector_provider.dart';
import '../../store/collector_notification_provider.dart';
import '../../theme/collector_colors.dart';
import '../../utils/collector_debug_log.dart';
import 'collector_notifications_screen.dart';
import 'collector_area_filter_sheet.dart';
import 'collector_customer_detail_sheet.dart';
import 'collector_payment_status_badge.dart';

final NumberFormat _rupiahFmt = NumberFormat.decimalPattern('id_ID');

String _rupiah(num? v) {
  final n = (v ?? 0).round();
  return 'Rp ${_rupiahFmt.format(n)}';
}

Map<String, dynamic>? _customerRow(dynamic raw) {
  if (raw is Map<String, dynamic>) return raw;
  if (raw is Map) return Map<String, dynamic>.from(raw);
  return null;
}

num? _coerceNum(dynamic v) {
  if (v == null) return null;
  if (v is num) return v;
  if (v is String) return num.tryParse(v);
  return num.tryParse(v.toString());
}

/// Halaman Pelanggan kolektor (Field Collector) — layout mengikuti desain Stitch.
class CollectorCustomersScreen extends StatefulWidget {
  const CollectorCustomersScreen({
    super.key,
    required this.onSync,
    this.initialStatus = '',
    this.syncStamp = 0,
  });

  final Future<void> Function() onSync;

  /// Filter chip awal (dari dashboard: `unpaid`, `paid`, `isolir`, atau kosong = semua).
  final String initialStatus;

  /// Naikkan dari parent agar filter & fetch diselaraskan saat tap kartu ringkasan.
  final int syncStamp;

  @override
  State<CollectorCustomersScreen> createState() =>
      _CollectorCustomersScreenState();
}

class _CollectorCustomersScreenState extends State<CollectorCustomersScreen> {
  final _search = TextEditingController();
  Timer? _searchDebounce;
  String _status = '';

  /// Kosong = semua wilayah; nilai = string persis seperti `collector_areas.area` di server.
  String _areaFilter = '';
  bool _syncing = false;
  int _loadGeneration = 0;

  Future<void> _loadCustomers({
    String? statusOverride,
    bool force = false,
  }) async {
    final gen = ++_loadGeneration;
    final status = statusOverride ?? _status;
    collectorDbg(
      'Pelanggan: load gen=$gen status="$status" area="$_areaFilter" stamp=${widget.syncStamp}',
    );
    final col = context.read<CollectorProvider>();
    await col.fetchCustomers(
      status: status,
      q: _search.text,
      area: _areaFilter,
      force: force,
    );
    if (!mounted || gen != _loadGeneration) return;
    collectorDbg(
      'Pelanggan: load gen=$gen selesai → ${col.customers.length} baris',
    );
  }

  @override
  void initState() {
    super.initState();
    _status = widget.initialStatus;
    collectorDbg(
      'Pelanggan: initState status="$_status" stamp=${widget.syncStamp}',
    );
  }

  @override
  void dispose() {
    _searchDebounce?.cancel();
    _search.dispose();
    super.dispose();
  }

  void _onSearchChanged(String _) {
    _searchDebounce?.cancel();
    _searchDebounce = Timer(const Duration(milliseconds: 350), _reload);
  }

  void _clearSearch() {
    _searchDebounce?.cancel();
    _search.clear();
    _reload();
  }

  @override
  void didUpdateWidget(covariant CollectorCustomersScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.syncStamp != widget.syncStamp) {
      collectorDbg(
        'Pelanggan: didUpdateWidget stamp ${oldWidget.syncStamp}→${widget.syncStamp} '
        'status "${oldWidget.initialStatus}"→"${widget.initialStatus}"',
      );
      setState(() => _status = widget.initialStatus);
      _loadCustomers(statusOverride: widget.initialStatus);
    }
  }

  Future<void> _reload() async {
    await _loadCustomers();
  }

  void _setFilter(String s) {
    collectorDbg('Pelanggan: chip filter → "$s"');
    setState(() => _status = s);
    _loadCustomers(statusOverride: s);
  }

  void _applyAreaFilter(String area) {
    collectorDbg('Pelanggan: filter area → "$area"');
    setState(() => _areaFilter = area);
    _loadCustomers();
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
    _applyAreaFilter(picked);
  }

  Future<void> _doSync() async {
    if (_syncing) return;
    setState(() => _syncing = true);
    try {
      context.read<CollectorProvider>().fetchCollectorAreas(force: true);
      await widget.onSync();
      await _reload();
    } finally {
      if (mounted) setState(() => _syncing = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final (customers, customersLoading, customersError) = context.select(
      (CollectorProvider p) =>
          (p.customers, p.customersLoading, p.customersError),
    );
    const primary = Color(0xFF001F3F);
    const bg = FieldCollectorColors.dashboardCanvas;

    return Scaffold(
      backgroundColor: bg,
      appBar: AppBar(
        backgroundColor: Colors.white,
        foregroundColor: primary,
        elevation: 0,
        surfaceTintColor: Colors.transparent,
        toolbarHeight: 68,
        titleSpacing: 16,
        title: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Text(
              'Pelanggan',
              style: TextStyle(
                fontWeight: FontWeight.w600,
                fontSize: 20,
                height: 1.2,
                letterSpacing: -0.1,
                color: primary,
              ),
            ),
            Text(
              _areaFilter.isEmpty ? 'Semua wilayah' : _areaFilter,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: 13,
                fontWeight: FontWeight.w500,
                height: 1.2,
                color: primary.withValues(alpha: 0.62),
              ),
            ),
          ],
        ),
        actions: [
          _headerAction(
            tooltip: 'Filter area',
            icon: Icons.tune_rounded,
            highlighted: _areaFilter.isNotEmpty,
            onTap: () => _openAreaFilterSheet(),
          ),
          const _CustomersNotificationAction(),
          const SizedBox(width: 10),
        ],
      ),
      body: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 12, 16, 0),
            child: ValueListenableBuilder<TextEditingValue>(
              valueListenable: _search,
              builder: (context, value, _) {
                return TextField(
                  controller: _search,
                  textInputAction: TextInputAction.search,
                  style: const TextStyle(
                    fontSize: 15,
                    fontWeight: FontWeight.w500,
                    height: 1.25,
                    color: FieldCollectorColors.onSurface,
                  ),
                  decoration: InputDecoration(
                    hintText: 'Cari nama atau ID…',
                    hintStyle: TextStyle(
                      fontSize: 14,
                      fontWeight: FontWeight.w400,
                      color: FieldCollectorColors.onSurfaceVariant.withValues(
                        alpha: 0.7,
                      ),
                    ),
                    prefixIcon: const Icon(Icons.search_rounded, size: 20),
                    suffixIcon: value.text.trim().isEmpty
                        ? null
                        : IconButton(
                            tooltip: 'Hapus pencarian',
                            onPressed: _clearSearch,
                            icon: const Icon(Icons.close_rounded, size: 18),
                          ),
                    filled: true,
                    fillColor: Colors.white,
                    contentPadding: const EdgeInsets.symmetric(
                      vertical: 12,
                      horizontal: 4,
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
                        color: primary.withValues(alpha: 0.28),
                      ),
                    ),
                  ),
                  onChanged: _onSearchChanged,
                  onSubmitted: (_) {
                    _searchDebounce?.cancel();
                    _reload();
                  },
                );
              },
            ),
          ),
          const SizedBox(height: 10),
          SizedBox(
            height: 34,
            child: ListView(
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.symmetric(horizontal: 16),
              children: [
                _FilterChip(
                  label: 'Semua',
                  value: '',
                  current: _status,
                  onTap: _setFilter,
                ),
                _FilterChip(
                  label: 'Belum Lunas',
                  value: 'unpaid',
                  current: _status,
                  onTap: _setFilter,
                ),
                _FilterChip(
                  label: 'Lunas',
                  value: 'paid',
                  current: _status,
                  onTap: _setFilter,
                ),
                _FilterChip(
                  label: 'Isolir',
                  value: 'isolir',
                  current: _status,
                  onTap: _setFilter,
                ),
                _FilterChip(
                  label: 'Nonaktif',
                  value: 'nonaktif',
                  current: _status,
                  onTap: _setFilter,
                ),
                _FilterChip(
                  label: 'Baru',
                  value: 'baru',
                  current: _status,
                  onTap: _setFilter,
                ),
              ],
            ),
          ),
          const SizedBox(height: 10),
          Expanded(
            child: customersLoading && customers.isEmpty
                ? const Center(
                    child: CircularProgressIndicator(
                      color: FieldCollectorColors.primaryContainer,
                    ),
                  )
                : customersError != null && customers.isEmpty
                ? Center(
                    child: Padding(
                      padding: const EdgeInsets.all(24),
                      child: Column(
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: [
                          Text(customersError, textAlign: TextAlign.center),
                          TextButton(
                            onPressed: _reload,
                            child: const Text('Coba lagi'),
                          ),
                        ],
                      ),
                    ),
                  )
                : RefreshIndicator(
                    color: FieldCollectorColors.primaryContainer,
                    onRefresh: _doSync,
                    child:
                        !customersLoading &&
                            customers.isEmpty &&
                            customersError == null
                        ? ListView(
                            physics: const AlwaysScrollableScrollPhysics(),
                            children: [
                              SizedBox(
                                height:
                                    MediaQuery.sizeOf(context).height * 0.35,
                                child: Center(
                                  child: Text(
                                    'Belum ada pelanggan untuk filter ini.',
                                    style: TextStyle(
                                      fontSize: 14,
                                      fontWeight: FontWeight.w500,
                                      height: 1.35,
                                      color: Colors.grey.shade700,
                                    ),
                                  ),
                                ),
                              ),
                            ],
                          )
                        : ListView.builder(
                            physics: const AlwaysScrollableScrollPhysics(),
                            padding: const EdgeInsets.fromLTRB(16, 4, 16, 20),
                            addAutomaticKeepAlives: false,
                            itemCount: customers.length,
                            itemBuilder: (context, i) {
                              final row = _customerRow(customers[i]);
                              if (row == null) return const SizedBox.shrink();
                              return Padding(
                                padding: const EdgeInsets.only(bottom: 12),
                                child: _CustomerCard(
                                  row: row,
                                  onOpenDetail: () =>
                                      showCollectorCustomerDetailSheet(
                                        context,
                                        row: row,
                                        onRefreshCustomers: () =>
                                            _loadCustomers(force: true),
                                      ),
                                ),
                              );
                            },
                          ),
                  ),
          ),
        ],
      ),
    );
  }

  Widget _headerAction({
    required String tooltip,
    required IconData icon,
    required VoidCallback onTap,
    bool highlighted = false,
    bool badge = false,
  }) {
    return Padding(
      padding: const EdgeInsets.only(left: 6),
      child: Tooltip(
        message: tooltip,
        child: Material(
          color: highlighted
              ? const Color(0xFFE8EEF7)
              : const Color(0xFFF1F5F9),
          borderRadius: BorderRadius.circular(14),
          child: InkWell(
            onTap: onTap,
            borderRadius: BorderRadius.circular(14),
            child: SizedBox(
              width: 42,
              height: 42,
              child: Stack(
                alignment: Alignment.center,
                children: [
                  Icon(
                    icon,
                    size: 22,
                    color: FieldCollectorColors.primaryContainer,
                  ),
                  if (badge)
                    const Positioned(
                      right: 9,
                      top: 9,
                      child: DecoratedBox(
                        decoration: BoxDecoration(
                          color: Color(0xFFFF1744),
                          shape: BoxShape.circle,
                        ),
                        child: SizedBox(width: 8, height: 8),
                      ),
                    ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _CustomersNotificationAction extends StatelessWidget {
  const _CustomersNotificationAction();

  @override
  Widget build(BuildContext context) {
    final unread = context.select(
      (CollectorNotificationProvider p) => p.unreadCount,
    );
    return Padding(
      padding: const EdgeInsets.only(left: 6),
      child: Tooltip(
        message: 'Notifikasi',
        child: Material(
          color: unread > 0 ? const Color(0xFFE8EEF7) : const Color(0xFFF1F5F9),
          borderRadius: BorderRadius.circular(14),
          child: InkWell(
            onTap: () async {
              final nav = Navigator.of(context);
              final notifProv = context.read<CollectorNotificationProvider>();
              await nav.push<void>(
                MaterialPageRoute<void>(
                  builder: (_) => const CollectorNotificationsScreen(),
                ),
              );
              await notifProv.fetchNotifications(silent: true);
            },
            borderRadius: BorderRadius.circular(14),
            child: SizedBox(
              width: 42,
              height: 42,
              child: Stack(
                alignment: Alignment.center,
                children: [
                  const Icon(
                    Icons.notifications_none_rounded,
                    size: 22,
                    color: FieldCollectorColors.primaryContainer,
                  ),
                  if (unread > 0)
                    const Positioned(
                      right: 9,
                      top: 9,
                      child: DecoratedBox(
                        decoration: BoxDecoration(
                          color: Color(0xFFFF1744),
                          shape: BoxShape.circle,
                        ),
                        child: SizedBox(width: 8, height: 8),
                      ),
                    ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _FilterChip extends StatelessWidget {
  const _FilterChip({
    required this.label,
    required this.value,
    required this.current,
    required this.onTap,
  });

  final String label;
  final String value;
  final String current;
  final void Function(String) onTap;

  @override
  Widget build(BuildContext context) {
    final sel = current == value;
    const radius = 8.0;
    final borderColor = sel
        ? FieldCollectorColors.primaryContainer
        : const Color(0xFF9AABC0);
    return Padding(
      padding: const EdgeInsets.only(right: 6),
      child: Material(
        color: sel ? FieldCollectorColors.primaryContainer : Colors.white,
        borderRadius: BorderRadius.circular(radius),
        child: InkWell(
          onTap: () => onTap(value),
          borderRadius: BorderRadius.circular(radius),
          child: Ink(
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(radius),
              border: Border.all(color: borderColor, width: 1.2),
            ),
            child: SizedBox(
              height: 34,
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 12),
                child: Center(
                  child: Text(
                    label,
                    style: TextStyle(
                      color: sel
                          ? Colors.white
                          : FieldCollectorColors.primaryContainer,
                      fontWeight: FontWeight.w700,
                      fontSize: 13,
                      height: 1.1,
                      letterSpacing: 0.1,
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _CustomerCard extends StatelessWidget {
  const _CustomerCard({required this.row, required this.onOpenDetail});

  final Map<String, dynamic> row;
  final VoidCallback onOpenDetail;

  @override
  Widget build(BuildContext context) {
    final name = row['name']?.toString() ?? '';
    final addr = row['address']?.toString() ?? '';
    final ps = row['payment_status']?.toString() ?? '';
    final lifePs = row['lifetime_payment_status']?.toString() ?? ps;
    final st = row['status']?.toString().toLowerCase() ?? '';
    final price = _coerceNum(row['package_price'])?.round() ?? 0;
    final custId = row['customer_id']?.toString();
    final username = row['username']?.toString() ?? '';
    final idLine = custId != null && custId.isNotEmpty
        ? 'ID: $custId'
        : (username.isNotEmpty ? 'ID: $username' : 'ID: ${row['id']}');

    final isIsolir = st == 'suspended';
    final isInactive = st == 'inactive';
    final areaStr = (row['area']?.toString() ?? '').trim();
    final areaDisplay = areaStr.isEmpty ? '—' : areaStr;

    final badgeStyle = collectorPaymentBadgeFor(
      isIsolirAccount: isIsolir,
      isInactiveAccount: isInactive,
      paymentStatus: ps,
      lifetimePaymentStatus: lifePs,
    );
    final initial = name.trim().isEmpty ? '?' : name.trim()[0].toUpperCase();

    return Material(
      color: Colors.transparent,
      child: InkWell(
        onTap: onOpenDetail,
        borderRadius: BorderRadius.circular(20),
        child: Ink(
          decoration: BoxDecoration(
            color: Colors.white,
            borderRadius: BorderRadius.circular(20),
            border: Border.all(color: Colors.white, width: 1.5),
            boxShadow: const [
              BoxShadow(
                color: Color(0x14001F3F),
                blurRadius: 14,
                offset: Offset(0, 5),
              ),
            ],
          ),
          child: ClipRRect(
            borderRadius: BorderRadius.circular(18.5),
            child: IntrinsicHeight(
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Container(width: 7, color: badgeStyle.foreground),
                  Expanded(
                    child: Padding(
                      padding: const EdgeInsets.fromLTRB(12, 14, 12, 14),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          Row(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Container(
                                width: 42,
                                height: 42,
                                alignment: Alignment.center,
                                decoration: BoxDecoration(
                                  color: const Color(0xFFF1F5F9),
                                  borderRadius: BorderRadius.circular(14),
                                ),
                                child: Text(
                                  initial,
                                  style: const TextStyle(
                                    fontWeight: FontWeight.w700,
                                    fontSize: 17,
                                    height: 1,
                                    color:
                                        FieldCollectorColors.primaryContainer,
                                  ),
                                ),
                              ),
                              const SizedBox(width: 10),
                              Expanded(
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Text(
                                      name,
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: const TextStyle(
                                        fontWeight: FontWeight.w600,
                                        fontSize: 16,
                                        height: 1.25,
                                        letterSpacing: 0.1,
                                        color: FieldCollectorColors.onSurface,
                                      ),
                                    ),
                                    const SizedBox(height: 3),
                                    Text(
                                      idLine,
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: TextStyle(
                                        fontSize: 13,
                                        fontWeight: FontWeight.w500,
                                        height: 1.2,
                                        color: FieldCollectorColors
                                            .onSurfaceVariant
                                            .withValues(alpha: 0.88),
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                              const SizedBox(width: 8),
                              Column(
                                crossAxisAlignment: CrossAxisAlignment.end,
                                children: [
                                  badgeStyle.buildPill(fontSize: 12),
                                  const SizedBox(height: 6),
                                  const Text(
                                    'Area',
                                    style: TextStyle(
                                      fontSize: 11,
                                      fontWeight: FontWeight.w500,
                                      height: 1.15,
                                      color:
                                          FieldCollectorColors.onSurfaceVariant,
                                    ),
                                  ),
                                  ConstrainedBox(
                                    constraints: const BoxConstraints(
                                      maxWidth: 118,
                                    ),
                                    child: Text(
                                      areaDisplay,
                                      textAlign: TextAlign.end,
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: const TextStyle(
                                        fontSize: 13,
                                        fontWeight: FontWeight.w500,
                                        height: 1.2,
                                        letterSpacing: 0.2,
                                        color: FieldCollectorColors.onSurface,
                                      ),
                                    ),
                                  ),
                                ],
                              ),
                            ],
                          ),
                          const SizedBox(height: 10),
                          Row(
                            children: [
                              const Icon(
                                Icons.home_work_rounded,
                                size: 16,
                                color: FieldCollectorColors.onSurfaceVariant,
                              ),
                              const SizedBox(width: 6),
                              Expanded(
                                child: Text(
                                  addr.isEmpty ? 'Alamat belum diisi' : addr,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(
                                    fontSize: 13,
                                    fontWeight: FontWeight.w500,
                                    height: 1.3,
                                    color: FieldCollectorColors.onSurfaceVariant
                                        .withValues(alpha: 0.92),
                                  ),
                                ),
                              ),
                            ],
                          ),
                          const SizedBox(height: 12),
                          Row(
                            children: [
                              Expanded(
                                child: Text(
                                  _rupiah(price),
                                  style: const TextStyle(
                                    fontWeight: FontWeight.w600,
                                    fontSize: 17,
                                    height: 1.2,
                                    letterSpacing: -0.1,
                                    color: FieldCollectorColors.onSurface,
                                  ),
                                ),
                              ),
                              Container(
                                width: 34,
                                height: 34,
                                decoration: BoxDecoration(
                                  color: const Color(0xFFF1F5F9),
                                  borderRadius: BorderRadius.circular(12),
                                ),
                                child: const Icon(
                                  Icons.chevron_right_rounded,
                                  size: 22,
                                  color: FieldCollectorColors.primaryContainer,
                                ),
                              ),
                            ],
                          ),
                        ],
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
