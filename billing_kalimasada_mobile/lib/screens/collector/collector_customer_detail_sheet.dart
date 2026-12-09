import 'dart:async';

import 'package:flutter/material.dart';
import 'package:intl/intl.dart';
import 'package:provider/provider.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../store/collector_provider.dart';
import '../../utils/whatsapp_uri.dart';
import '../../theme/collector_colors.dart';
import '../../widgets/pppoe_traffic_card.dart';
import 'collector_invoice_receipt_screen.dart';
import 'collector_receive_payment_screen.dart';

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

String? _waLaunchUri(String raw) => waLaunchUri(raw);

Uri? _mapsUri(double? lat, double? lng) {
  if (lat == null || lng == null) return null;
  if (lat == 0 && lng == 0) return null;
  return Uri.parse('https://www.google.com/maps/search/?api=1&query=$lat,$lng');
}

Future<void> showCollectorCustomerDetailSheet(
  BuildContext context, {
  required Map<String, dynamic> row,
  Future<void> Function()? onRefreshCustomers,
}) {
  return showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    backgroundColor: FieldCollectorColors.surface,
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(20)),
    ),
    builder: (sheetCtx) {
      final h = MediaQuery.sizeOf(sheetCtx).height;
      return SizedBox(
        height: h * 0.9,
        child: _CollectorCustomerDetailPanel(
          row: row,
          parentContext: context,
          onRefreshCustomers: onRefreshCustomers,
        ),
      );
    },
  );
}

class _CollectorCustomerDetailPanel extends StatefulWidget {
  const _CollectorCustomerDetailPanel({
    required this.row,
    required this.parentContext,
    this.onRefreshCustomers,
  });

  final Map<String, dynamic> row;
  final BuildContext parentContext;
  final Future<void> Function()? onRefreshCustomers;

  @override
  State<_CollectorCustomerDetailPanel> createState() =>
      _CollectorCustomerDetailPanelState();
}

class _CollectorCustomerDetailPanelState
    extends State<_CollectorCustomerDetailPanel> {
  List<Map<String, dynamic>> _history = [];
  List<Map<String, dynamic>> _billingMonths = [];
  int _billingYear = DateTime.now().year;
  int _billingEndYear = 2027;
  Map<String, dynamic> _pppSession = {};
  bool _loadingDetail = true;
  String? _detailError;
  bool _isolirLoading = false;
  bool _monthActionLoading = false;
  bool _billingCalendarFallback = false;
  late String _phoneDisplay;
  bool _phoneSaving = false;
  bool _dueDateSaving = false;

  int? get _customerId => int.tryParse(widget.row['id']?.toString() ?? '');

  Map<String, dynamic>? _primaryOpenInvoice() {
    for (final inv in _history) {
      final st = (inv['status']?.toString() ?? '').toLowerCase();
      if (st.isNotEmpty && st != 'paid') return inv;
    }
    return null;
  }

  int? _latestPaidInvoiceId() {
    Map<String, dynamic>? best;
    DateTime? bestAt;
    for (final inv in _history) {
      final st = (inv['status']?.toString() ?? '').toLowerCase();
      if (st != 'paid') continue;
      final raw =
          inv['payment_date']?.toString() ??
          inv['updated_at']?.toString() ??
          inv['created_at']?.toString();
      final dt = raw != null ? DateTime.tryParse(raw) : null;
      if (best == null ||
          (dt != null && (bestAt == null || dt.isAfter(bestAt)))) {
        best = inv;
        bestAt = dt;
      }
    }
    if (best == null) return null;
    return int.tryParse(best['id']?.toString() ?? '');
  }

  String _formatDueDateLabel(String? iso) {
    if (iso == null || iso.isEmpty) return '—';
    final d = DateTime.tryParse(iso);
    if (d == null) return iso;
    return DateFormat('EEEE, d MMMM yyyy', 'id_ID').format(d);
  }

  String _toYmd(DateTime d) {
    String p(int n) => n.toString().padLeft(2, '0');
    return '${d.year}-${p(d.month)}-${p(d.day)}';
  }

  @override
  void initState() {
    super.initState();
    _phoneDisplay = widget.row['phone']?.toString().trim() ?? '';
    WidgetsBinding.instance.addPostFrameCallback((_) => _loadDetail());
  }

  List<Map<String, dynamic>> _synthesizeBillingMonths({
    required int startYear,
    required int startMonth,
    required int endYear,
    num amount = 0,
    String? packageName,
  }) {
    const names = [
      'Januari',
      'Februari',
      'Maret',
      'April',
      'Mei',
      'Juni',
      'Juli',
      'Agustus',
      'September',
      'Oktober',
      'November',
      'Desember',
    ];
    final months = <Map<String, dynamic>>[];
    for (var y = startYear; y <= endYear; y++) {
      final mFrom = y == startYear ? startMonth : 1;
      for (var m = mFrom; m <= 12; m++) {
        months.add({
          'year': y,
          'month': m,
          'label': '${names[m - 1]} $y',
          'invoice_id': null,
          'invoice_number': null,
          'due_date': null,
          'amount': amount,
          'status': 'none',
          'paid': false,
          'package_name': packageName,
        });
      }
    }
    return months;
  }

  Future<void> _loadDetail() async {
    final id = _customerId;
    if (id == null) {
      setState(() {
        _loadingDetail = false;
        _detailError = 'ID pelanggan tidak valid';
      });
      return;
    }
    setState(() {
      _loadingDetail = true;
      _detailError = null;
      _billingCalendarFallback = false;
    });
    try {
      final col = context.read<CollectorProvider>();
      final cal = await col.fetchCustomerBillingCalendar(id);
      final hist = await col.fetchCustomerInvoiceHistory(id);
      final ppp = await col.fetchCustomerPppSession(id);
      if (!mounted) return;
      final monthsRaw = cal?['months'];
      final months = <Map<String, dynamic>>[];
      if (monthsRaw is List) {
        for (final e in monthsRaw) {
          if (e is Map) months.add(Map<String, dynamic>.from(e));
        }
      }
      final inactive = cal?['inactive'] == true;
      final now = DateTime.now();
      final startYear =
          _coerceNum(cal?['start_year'])?.toInt() ??
          _coerceNum(cal?['year'])?.toInt() ??
          now.year;
      final endYear = _coerceNum(cal?['end_year'])?.toInt() ?? 2027;
      var usedFallback = false;
      if (months.isEmpty && !inactive) {
        final pkg = widget.row['package_name']?.toString();
        final price =
            _coerceNum(cal?['amount_per_month']) ??
            _coerceNum(widget.row['package_price']) ??
            _coerceNum(widget.row['price']) ??
            0;
        months.addAll(
          _synthesizeBillingMonths(
            startYear: startYear,
            startMonth: _coerceNum(cal?['start_month'])?.toInt() ?? now.month,
            endYear: endYear,
            amount: price,
            packageName: pkg,
          ),
        );
        usedFallback = true;
      }
      setState(() {
        _billingYear = startYear;
        _billingEndYear = endYear;
        _billingMonths = months;
        _billingCalendarFallback = usedFallback;
        _history = hist;
        _pppSession = ppp;
        _loadingDetail = false;
      });
    } catch (e) {
      if (mounted) {
        setState(() {
          _loadingDetail = false;
          _detailError = e.toString();
        });
      }
    }
  }

  Future<void> _onBillingMonthTap(Map<String, dynamic> monthRow) async {
    final cid = _customerId;
    if (cid == null || _monthActionLoading) return;
    final paid = monthRow['paid'] == true;
    final invoiceId = int.tryParse(monthRow['invoice_id']?.toString() ?? '');
    final year = _coerceNum(monthRow['year'])?.toInt() ?? _billingYear;
    final month = _coerceNum(monthRow['month'])?.toInt() ?? 0;
    if (month < 1 || month > 12) return;

    final st = (widget.row['status']?.toString() ?? '').toLowerCase().trim();
    final isIsolir =
        st == 'suspended' || st == 'suspend' || st == 'isolir' || st == 'isolated';
    final isInactive = st == 'inactive' || st == 'nonaktif';

    // Sudah lunas → buka resi bila ada invoice.
    if (paid && invoiceId != null && invoiceId > 0) {
      final parent = widget.parentContext;
      Navigator.pop(context);
      await Future<void>.delayed(Duration.zero);
      if (!parent.mounted) return;
      await Navigator.of(parent).push<void>(
        MaterialPageRoute<void>(
          builder: (_) => CollectorInvoiceReceiptScreen(
            customerId: cid,
            invoiceIds: [invoiceId],
          ),
        ),
      );
      return;
    }

    // Isolir / nonaktif: tidak buat tagihan baru.
    if (isInactive) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Pelanggan nonaktif tidak bisa ditagih.')),
      );
      return;
    }
    if (isIsolir && (invoiceId == null || invoiceId <= 0)) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('Pelanggan isolir tidak dapat tagihan baru.'),
        ),
      );
      return;
    }

    // Belum lunas → buat invoice bulan itu dulu agar kode tampil di layar bayar
    // (hanya pelanggan aktif; isolir hanya pakai invoice yang sudah ada).
    setState(() => _monthActionLoading = true);
    if (isIsolir && invoiceId != null && invoiceId > 0) {
      if (!mounted) return;
      setState(() => _monthActionLoading = false);
      final amount = _coerceNum(monthRow['amount'])?.round() ?? 0;
      final label = monthRow['label']?.toString() ?? '';
      final pkg = monthRow['package_name']?.toString();
      final parent = widget.parentContext;
      Navigator.pop(context);
      await Future<void>.delayed(Duration.zero);
      if (!parent.mounted) return;
      final result = await Navigator.of(parent).push<Object?>(
        MaterialPageRoute<Object?>(
          builder: (_) => CollectorReceivePaymentScreen(
            customerId: cid,
            customerSnapshot: Map<String, dynamic>.from(widget.row),
            billYear: year,
            billMonth: month,
            billAmount: amount,
            billLabel: label,
            billPackageName: pkg,
            preselectInvoiceIds: [invoiceId],
          ),
        ),
      );
      if (result is Map &&
          (result['success'] == true || result['paid_invoice_ids'] != null)) {
        await widget.onRefreshCustomers?.call();
      }
      return;
    }

    final ensured = await context.read<CollectorProvider>().ensureMonthInvoice(
      cid,
      year: year,
      month: month,
    );
    if (!mounted) return;
    setState(() => _monthActionLoading = false);
    if (ensured.error != null || ensured.data == null) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(ensured.error ?? 'Gagal menyiapkan tagihan')),
      );
      return;
    }
    final readyId = int.tryParse(ensured.data!['id']?.toString() ?? '');
    final amount = _coerceNum(monthRow['amount'])?.round() ??
        _coerceNum(ensured.data!['amount'])?.round() ??
        0;
    final label = monthRow['label']?.toString() ?? '';
    final pkg = monthRow['package_name']?.toString();
    final parent = widget.parentContext;
    Navigator.pop(context);
    await Future<void>.delayed(Duration.zero);
    if (!parent.mounted) return;
    final result = await Navigator.of(parent).push<Object?>(
      MaterialPageRoute<Object?>(
        builder: (_) => CollectorReceivePaymentScreen(
          customerId: cid,
          customerSnapshot: Map<String, dynamic>.from(widget.row),
          billYear: year,
          billMonth: month,
          billAmount: amount,
          billLabel: label,
          billPackageName: pkg,
          preselectInvoiceIds:
              readyId != null && readyId > 0 ? [readyId] : const [],
        ),
      ),
    );
    if (result is Map &&
        (result['success'] == true || result['paid_invoice_ids'] != null)) {
      await widget.onRefreshCustomers?.call();
    }
  }

  Future<void> _editPhone() async {
    final cid = _customerId;
    if (cid == null) return;
    final ctrl = TextEditingController(text: _phoneDisplay);
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Edit nomor WhatsApp'),
        content: TextField(
          controller: ctrl,
          keyboardType: TextInputType.phone,
          decoration: const InputDecoration(
            labelText: 'Nomor HP / WA',
            hintText: '08xxxxxxxxxx',
            border: OutlineInputBorder(),
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: const Text('Batal'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('Simpan'),
          ),
        ],
      ),
    );
    final newPhone = ctrl.text.trim();
    ctrl.dispose();
    if (ok != true || !mounted) return;
    setState(() => _phoneSaving = true);
    final err = await context.read<CollectorProvider>().updateCustomerPhone(
      cid,
      newPhone,
    );
    if (!mounted) return;
    setState(() {
      _phoneSaving = false;
      if (err == null) _phoneDisplay = newPhone;
    });
    if (err != null) {
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(err)));
    } else {
      widget.row['phone'] = newPhone;
      await widget.onRefreshCustomers?.call();
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(const SnackBar(content: Text('Nomor HP diperbarui')));
      }
    }
  }

  Future<void> _editDueDate(Map<String, dynamic> inv) async {
    final cid = _customerId;
    final invoiceId = int.tryParse(inv['id']?.toString() ?? '');
    if (cid == null || invoiceId == null) return;
    final currentIso = inv['due_date']?.toString() ?? '';
    final initial = DateTime.tryParse(currentIso) ?? DateTime.now();
    final picked = await showDatePicker(
      context: context,
      initialDate: initial,
      firstDate: DateTime(2020),
      lastDate: DateTime(2035, 12, 31),
      helpText: 'Pilih jatuh tempo',
      cancelText: 'Batal',
      confirmText: 'Simpan',
    );
    if (picked == null || !mounted) return;
    setState(() => _dueDateSaving = true);
    final ymd = _toYmd(picked);
    final err = await context.read<CollectorProvider>().updateInvoiceDueDate(
      cid,
      invoiceId,
      ymd,
    );
    if (!mounted) return;
    setState(() => _dueDateSaving = false);
    if (err != null) {
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(err)));
      return;
    }
    setState(() {
      final idx = _history.indexWhere(
        (h) => h['id']?.toString() == invoiceId.toString(),
      );
      if (idx >= 0) {
        _history[idx] = Map<String, dynamic>.from(_history[idx])
          ..['due_date'] = ymd;
      }
    });
    if (mounted) {
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(const SnackBar(content: Text('Jatuh tempo diperbarui')));
    }
  }

  Future<void> _promptIsolir() async {
    final cid = _customerId;
    if (cid == null) return;
    final reasonCtrl = TextEditingController(
      text: 'Peringatan penagihan kolektor',
    );
    final confirm = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Isolir pelanggan?'),
        content: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Text(
                'Layanan internet akan ditangguhkan (status isolir). Gunakan untuk peringatan penagihan sesuai kebijakan perusahaan.',
                style: TextStyle(fontSize: 14, height: 1.35),
              ),
              const SizedBox(height: 12),
              TextField(
                controller: reasonCtrl,
                decoration: const InputDecoration(
                  labelText: 'Alasan / catatan',
                  border: OutlineInputBorder(),
                ),
                maxLines: 2,
              ),
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: const Text('Batal'),
          ),
          FilledButton(
            style: FilledButton.styleFrom(
              backgroundColor: const Color(0xFF93000A),
            ),
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('Isolir'),
          ),
        ],
      ),
    );
    final reasonText = reasonCtrl.text.trim();
    reasonCtrl.dispose();
    if (confirm != true || !mounted) return;

    setState(() => _isolirLoading = true);
    final err = await context.read<CollectorProvider>().collectorIsolirCustomer(
      cid,
      reason: reasonText.isNotEmpty
          ? reasonText
          : 'Isolir manual oleh kolektor (peringatan)',
    );
    if (!mounted) return;
    setState(() => _isolirLoading = false);
    if (err != null) {
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(err)));
      }
      return;
    }
    if (!mounted) return;
    Navigator.pop(context);
    final parentCtx = widget.parentContext;
    final refresh = widget.onRefreshCustomers;
    if (refresh != null) {
      unawaited(refresh());
    }
    if (parentCtx.mounted) {
      ScaffoldMessenger.of(parentCtx).showSnackBar(
        const SnackBar(
          content: Text('Status isolir disimpan. Daftar pelanggan diperbarui.'),
        ),
      );
    }
  }

  /// Tanpa mengandalkan [canLaunchUrl] saja (Android 11+ sering false tanpa &lt;queries&gt;).
  Future<void> _launchExternal(Uri uri) async {
    try {
      final ok = await launchUrl(uri, mode: LaunchMode.externalApplication);
      if (!ok && mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              'Tidak ada aplikasi untuk membuka: ${uri.scheme}://${uri.host}${uri.path}',
            ),
          ),
        );
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text('Gagal membuka tautan: $e')));
      }
    }
  }

  String _authModeLabel(String? m) {
    switch (m) {
      case 'radius':
        return 'RADIUS';
      case 'mikrotik':
        return 'Mikrotik';
      default:
        return '—';
    }
  }

  @override
  Widget build(BuildContext context) {
    final row = widget.row;
    final name = row['name']?.toString() ?? '';
    final phone = _phoneDisplay;
    final addr = row['address']?.toString() ?? '';
    final ps = row['payment_status']?.toString() ?? '';
    final lifePs = row['lifetime_payment_status']?.toString() ?? ps;
    final st = row['status']?.toString().toLowerCase() ?? '';
    final price = _coerceNum(row['package_price'])?.round() ?? 0;
    final pkg = row['package_name']?.toString() ?? '';
    final custId = row['customer_id']?.toString();
    final username = row['username']?.toString() ?? '';
    final idLine = custId != null && custId.isNotEmpty
        ? 'ID: $custId'
        : (username.isNotEmpty ? 'User: $username' : 'ID: ${row['id']}');

    final lat = _coerceNum(row['latitude'])?.toDouble();
    final lng = _coerceNum(row['longitude'])?.toDouble();
    final mapUri = _mapsUri(lat, lng);
    final waUri = phone.isNotEmpty ? _waLaunchUri(phone) : null;

    final pppoeRaw = row['pppoe_username']?.toString().trim() ?? '';
    final pppUser = pppoeRaw.isNotEmpty ? pppoeRaw : username;
    final pppProfile = row['pppoe_profile']?.toString().trim() ?? '';
    final routerName = row['router_name']?.toString().trim() ?? '';
    final loginChecked = _pppSession['login_checked']?.toString() ?? '';
    final pppOnline = _pppSession['online'] == true;
    final pppAuth = _pppSession['auth_mode']?.toString();

    final cid = _customerId;
    final isIsolir =
        st == 'suspended' || st == 'suspend' || st == 'isolir' || st == 'isolated';
    final isInactive = st == 'inactive' || st == 'nonaktif';
    final isPaid = ps == 'paid' || (ps == 'no_invoice' && lifePs == 'paid');
    final isLifetimeNew = lifePs == 'no_invoice';
    // Belum bayar = punya tagihan unpaid/overdue; bukan baru / nonaktif / isolir.
    final isUnpaidLike =
        !isInactive &&
        !isIsolir &&
        !isLifetimeNew &&
        (ps == 'unpaid' || ps == 'overdue');
    // Isolir/nonaktif: tidak buat tagihan baru. Isolir hanya boleh lunasi
    // tunggakan yang sudah ada (invoice unpaid di riwayat).
    final hasExistingUnpaidInvoice =
        !_loadingDetail &&
        _history.any((inv) {
          final s = (inv['status']?.toString() ?? '').toLowerCase();
          return s == 'unpaid' || s == 'overdue';
        });
    final showTagih =
        cid != null &&
        !isInactive &&
        !isPaid &&
        (isUnpaidLike || (isIsolir && hasExistingUnpaidInvoice));
    final showResi = !isIsolir && !isInactive && isPaid;

    late String badge;
    late Color badgeBg;
    late Color badgeFg;
    if (isInactive) {
      badge = 'Nonaktif';
      badgeBg = const Color(0xFFE8E8E8);
      badgeFg = const Color(0xFF5F5F5F);
    } else if (isIsolir) {
      badge = 'Isolir';
      badgeBg = FieldCollectorColors.errorContainer;
      badgeFg = FieldCollectorColors.onErrorContainer;
    } else if (ps == 'paid' || (ps == 'no_invoice' && lifePs == 'paid')) {
      badge = 'Lunas';
      badgeBg = const Color(0xFFD3F5D6);
      badgeFg = const Color(0xFF0D5A16);
    } else if (isLifetimeNew) {
      badge = 'Baru';
      badgeBg = const Color(0xFFD4E3FF);
      badgeFg = const Color(0xFF001C3A);
    } else {
      badge = 'Belum bayar';
      badgeBg = const Color(0xFFFFDAD6);
      badgeFg = const Color(0xFF93000A);
    }

    final parent = widget.parentContext;
    final tahunBerjalan = DateTime.now().year;

    return Column(
      children: [
        const SizedBox(height: 10),
        Center(
          child: Container(
            width: 40,
            height: 4,
            decoration: BoxDecoration(
              color: FieldCollectorColors.outlineVariant,
              borderRadius: BorderRadius.circular(99),
            ),
          ),
        ),
        Expanded(
          child: ListView(
            padding: const EdgeInsets.fromLTRB(20, 16, 20, 8),
            children: [
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          name,
                          style: Theme.of(context).textTheme.headlineSmall
                              ?.copyWith(
                                fontWeight: FontWeight.w700,
                                color: FieldCollectorColors.onSurface,
                              ),
                        ),
                        const SizedBox(height: 4),
                        Text(
                          idLine,
                          style: const TextStyle(
                            color: FieldCollectorColors.onSurfaceVariant,
                            fontSize: 13,
                          ),
                        ),
                      ],
                    ),
                  ),
                  Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 10,
                      vertical: 6,
                    ),
                    decoration: BoxDecoration(
                      color: badgeBg,
                      borderRadius: BorderRadius.circular(8),
                    ),
                    child: Text(
                      badge,
                      style: TextStyle(
                        fontSize: 11,
                        fontWeight: FontWeight.w800,
                        color: badgeFg,
                      ),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 16),
              _buildDueDateSection(context),
              const SizedBox(height: 12),
              _phoneContactTile(context, phone: phone, waUri: waUri),
              const SizedBox(height: 8),
              if (addr.isNotEmpty) ...[
                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const Icon(
                      Icons.home_work_outlined,
                      size: 20,
                      color: FieldCollectorColors.onSurfaceVariant,
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Text(
                        addr,
                        style: const TextStyle(
                          fontSize: 14,
                          height: 1.35,
                          color: FieldCollectorColors.onSurface,
                        ),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 12),
              ],
              _linkTile(
                context,
                icon: Icons.map_outlined,
                title: 'Peta',
                subtitle: mapUri != null
                    ? 'Buka lokasi di Google Maps'
                    : 'Koordinat belum diisi',
                enabled: mapUri != null,
                onTap: mapUri == null
                    ? null
                    : () {
                        _launchExternal(mapUri);
                      },
              ),
              const SizedBox(height: 16),
              _sectionCard(
                context,
                title: 'Status PPP (sesi)',
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    if (_loadingDetail)
                      const Padding(
                        padding: EdgeInsets.symmetric(vertical: 8),
                        child: Center(
                          child: SizedBox(
                            width: 22,
                            height: 22,
                            child: CircularProgressIndicator(
                              strokeWidth: 2,
                              color: FieldCollectorColors.primaryContainer,
                            ),
                          ),
                        ),
                      )
                    else if (!_pppSession.containsKey('online'))
                      const Text(
                        'Status sesi tidak dapat dimuat dari server.',
                        style: TextStyle(
                          fontSize: 12,
                          color: FieldCollectorColors.onSurfaceVariant,
                          height: 1.35,
                        ),
                      )
                    else if (loginChecked.isEmpty)
                      const Text(
                        'Login PPPoE belum diatur — tidak dapat mengecek sesi seperti di admin Mikrotik.',
                        style: TextStyle(
                          fontSize: 12,
                          color: FieldCollectorColors.onSurfaceVariant,
                          height: 1.35,
                        ),
                      )
                    else ...[
                      Row(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Container(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 8,
                              vertical: 4,
                            ),
                            decoration: BoxDecoration(
                              color: pppOnline
                                  ? const Color(0xFFD3F5D6)
                                  : const Color(0xFFE7E8E9),
                              borderRadius: BorderRadius.circular(6),
                            ),
                            child: Text(
                              pppOnline ? 'Online' : 'Offline',
                              style: TextStyle(
                                fontSize: 11,
                                fontWeight: FontWeight.w800,
                                color: pppOnline
                                    ? const Color(0xFF0D5A16)
                                    : FieldCollectorColors.onSurfaceVariant,
                              ),
                            ),
                          ),
                          const SizedBox(width: 8),
                          Expanded(
                            child: Text(
                              'Sama dengan indikator sesi di /admin/mikrotik (${_authModeLabel(pppAuth)}).',
                              style: const TextStyle(
                                fontSize: 11,
                                color: FieldCollectorColors.onSurfaceVariant,
                                height: 1.3,
                              ),
                            ),
                          ),
                        ],
                      ),
                      if (isIsolir)
                        const Padding(
                          padding: EdgeInsets.only(top: 8),
                          child: Text(
                            'Akun billing: terisolir (suspensi).',
                            style: TextStyle(
                              fontSize: 11,
                              color: Color(0xFF93000A),
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ),
                      const SizedBox(height: 10),
                      _kv('Login PPPoE', pppUser.isEmpty ? '—' : pppUser),
                      if (loginChecked.isNotEmpty && loginChecked != pppUser)
                        _kv('Dicek ke Mikrotik', loginChecked),
                      if (pppProfile.isNotEmpty) _kv('Profil', pppProfile),
                      if (routerName.isNotEmpty)
                        _kv('Router / NAS', routerName),
                    ],
                  ],
                ),
              ),
              if (_customerId != null) ...[
                const SizedBox(height: 12),
                _sectionCard(
                  context,
                  title: 'Trafik PPPoE',
                  child: PppoeTrafficCard(
                    endpoint:
                        '/api/mobile-adapter/collector/customer-traffic/$_customerId',
                    framed: false,
                  ),
                ),
              ],
              const SizedBox(height: 12),
              _sectionCard(
                context,
                title: 'Ringkasan tagihan',
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    _kv('Paket', pkg.isEmpty ? '—' : pkg),
                    _kv('Estimasi / tagihan bulanan', _rupiah(price)),
                  ],
                ),
              ),
              const SizedBox(height: 12),
              Text(
                'Riwayat tagihan (bulan ini – $_billingEndYear)',
                style: Theme.of(context).textTheme.titleSmall?.copyWith(
                  fontWeight: FontWeight.w700,
                  color: FieldCollectorColors.onSurface,
                ),
              ),
              const SizedBox(height: 4),
              Text(
                _billingCalendarFallback
                    ? 'Kalender perkiraan (API live belum siap). Tap bulan tetap mencoba buat invoice.'
                    : 'Tap bulan untuk menagih — kode invoice dibuat otomatis. Centang hijau = lunas.',
                style: TextStyle(
                  fontSize: 12,
                  color: _billingCalendarFallback
                      ? const Color(0xFF9A6700)
                      : FieldCollectorColors.onSurfaceVariant,
                  height: 1.35,
                ),
              ),
              const SizedBox(height: 8),
              if (_loadingDetail || _monthActionLoading)
                const Padding(
                  padding: EdgeInsets.symmetric(vertical: 24),
                  child: Center(
                    child: CircularProgressIndicator(
                      color: FieldCollectorColors.primaryContainer,
                    ),
                  ),
                )
              else if (_detailError != null)
                Text(
                  _detailError!,
                  style: const TextStyle(
                    color: FieldCollectorColors.onErrorContainer,
                  ),
                )
              else if (_billingMonths.isEmpty)
                Text(
                  isInactive
                      ? 'Pelanggan nonaktif — tidak ada tagihan.'
                      : 'Belum ada data kalender tagihan sampai $_billingEndYear.',
                  style: const TextStyle(
                    color: FieldCollectorColors.onSurfaceVariant,
                    height: 1.35,
                  ),
                )
              else
                ..._billingMonths.map(
                  (m) => _billingMonthTile(context, m),
                ),
            ],
          ),
        ),
        Padding(
          padding: EdgeInsets.fromLTRB(
            20,
            8,
            20,
            MediaQuery.paddingOf(context).bottom + 16,
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (showTagih)
                FilledButton.icon(
                  style: FilledButton.styleFrom(
                    backgroundColor: FieldCollectorColors.primaryContainer,
                    foregroundColor: Colors.white,
                    padding: const EdgeInsets.symmetric(vertical: 14),
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(10),
                    ),
                  ),
                  onPressed: () async {
                    Navigator.pop(context);
                    await Future<void>.delayed(Duration.zero);
                    if (!parent.mounted) return;
                    final result = await Navigator.of(parent).push<Object?>(
                      MaterialPageRoute<Object?>(
                        builder: (_) => CollectorReceivePaymentScreen(
                          customerId: cid,
                          customerSnapshot: Map<String, dynamic>.from(row),
                        ),
                      ),
                    );
                    var paidOk = false;
                    List<int>? paidInvoiceIds;
                    if (result is Map) {
                      paidOk =
                          result['success'] == true ||
                          result['paid_invoice_ids'] != null;
                      final raw = result['paid_invoice_ids'];
                      if (raw is List) {
                        paidInvoiceIds = raw
                            .map((e) => int.tryParse(e.toString()))
                            .whereType<int>()
                            .where((e) => e > 0)
                            .toList();
                      }
                    } else if (result == true) {
                      paidOk = true;
                    }
                    if (paidOk) {
                      await widget.onRefreshCustomers?.call();
                    }
                    if (paidOk && parent.mounted) {
                      await Navigator.of(parent).push<void>(
                        MaterialPageRoute<void>(
                          builder: (_) => CollectorInvoiceReceiptScreen(
                            customerId: cid,
                            invoiceIds: paidInvoiceIds,
                            invoiceId:
                                (paidInvoiceIds != null &&
                                    paidInvoiceIds.length == 1)
                                ? paidInvoiceIds.first
                                : null,
                          ),
                        ),
                      );
                    }
                  },
                  icon: const Icon(Icons.payments_outlined),
                  label: Text(isIsolir ? 'Bayar / aktifkan' : 'Tagih'),
                ),
              if (showResi && cid != null) ...[
                if (showTagih) const SizedBox(height: 8),
                OutlinedButton.icon(
                  style: OutlinedButton.styleFrom(
                    foregroundColor: FieldCollectorColors.onSurface,
                    padding: const EdgeInsets.symmetric(vertical: 14),
                    side: const BorderSide(
                      color: FieldCollectorColors.outlineVariant,
                    ),
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(10),
                    ),
                  ),
                  onPressed: () async {
                    Navigator.pop(context);
                    await Future<void>.delayed(Duration.zero);
                    if (!parent.mounted) return;
                    final paidInvId = _latestPaidInvoiceId();
                    await Navigator.of(parent).push<void>(
                      MaterialPageRoute<void>(
                        builder: (_) => CollectorInvoiceReceiptScreen(
                          customerId: cid,
                          invoiceId: paidInvId,
                        ),
                      ),
                    );
                  },
                  icon: const Icon(Icons.receipt_long_outlined),
                  label: const Text('Resi'),
                ),
              ],
              if (!isIsolir && cid != null) ...[
                if (showTagih || showResi) const SizedBox(height: 8),
                OutlinedButton.icon(
                  onPressed: _isolirLoading ? null : _promptIsolir,
                  style: OutlinedButton.styleFrom(
                    foregroundColor: const Color(0xFF93000A),
                    side: const BorderSide(color: Color(0xFFC62828)),
                    padding: const EdgeInsets.symmetric(vertical: 14),
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(10),
                    ),
                  ),
                  icon: _isolirLoading
                      ? const SizedBox(
                          width: 20,
                          height: 20,
                          child: CircularProgressIndicator(
                            strokeWidth: 2,
                            color: Color(0xFF93000A),
                          ),
                        )
                      : const Icon(Icons.portable_wifi_off_outlined),
                  label: Text(
                    _isolirLoading ? 'Memproses…' : 'Isolir (peringatan)',
                  ),
                ),
              ],
              const SizedBox(height: 10),
              OutlinedButton(
                onPressed: _isolirLoading ? null : () => Navigator.pop(context),
                style: OutlinedButton.styleFrom(
                  foregroundColor: FieldCollectorColors.onSurfaceVariant,
                  side: const BorderSide(
                    color: FieldCollectorColors.outlineVariant,
                  ),
                  padding: const EdgeInsets.symmetric(vertical: 14),
                  shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(10),
                  ),
                ),
                child: const Text('Batal'),
              ),
            ],
          ),
        ),
      ],
    );
  }

  Widget _buildDueDateSection(BuildContext context) {
    const green = Color(0xFF1B5E20);
    const greenBg = Color(0xFFE8F5E9);
    if (_loadingDetail) {
      return Container(
        width: double.infinity,
        padding: const EdgeInsets.all(16),
        decoration: BoxDecoration(
          color: greenBg,
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: const Color(0xFFA5D6A7)),
        ),
        child: const Center(
          child: SizedBox(
            width: 22,
            height: 22,
            child: CircularProgressIndicator(strokeWidth: 2, color: green),
          ),
        ),
      );
    }
    final inv = _primaryOpenInvoice();
    if (inv == null) {
      return Container(
        width: double.infinity,
        padding: const EdgeInsets.all(16),
        decoration: BoxDecoration(
          color: FieldCollectorColors.surfaceContainerHigh,
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: FieldCollectorColors.outlineVariant),
        ),
        child: const Text(
          'Belum ada tagihan terbuka — jatuh tempo akan tampil setelah faktur dibuat.',
          style: TextStyle(
            fontSize: 13,
            height: 1.35,
            color: FieldCollectorColors.onSurfaceVariant,
          ),
        ),
      );
    }
    final dueIso = inv['due_date']?.toString() ?? '';
    final dueLabel = _formatDueDateLabel(dueIso);
    final invNo = inv['invoice_number']?.toString() ?? '#${inv['id']}';
    return Material(
      color: greenBg,
      borderRadius: BorderRadius.circular(12),
      child: InkWell(
        onTap: _dueDateSaving ? null : () => _editDueDate(inv),
        borderRadius: BorderRadius.circular(12),
        child: Container(
          width: double.infinity,
          padding: const EdgeInsets.fromLTRB(16, 14, 12, 14),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(12),
            border: Border.all(color: const Color(0xFF66BB6A), width: 1.5),
          ),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      'JATUH TEMPO',
                      style: TextStyle(
                        fontSize: 11,
                        fontWeight: FontWeight.w800,
                        letterSpacing: 0.8,
                        color: green.withValues(alpha: 0.85),
                      ),
                    ),
                    const SizedBox(height: 6),
                    Text(
                      dueLabel,
                      style: const TextStyle(
                        fontSize: 22,
                        fontWeight: FontWeight.w900,
                        height: 1.2,
                        color: green,
                      ),
                    ),
                    const SizedBox(height: 6),
                    Text(
                      invNo,
                      style: TextStyle(
                        fontSize: 12,
                        color: green.withValues(alpha: 0.75),
                      ),
                    ),
                    const SizedBox(height: 4),
                    Text(
                      'Ketuk untuk ubah tanggal',
                      style: TextStyle(
                        fontSize: 11,
                        color: green.withValues(alpha: 0.65),
                      ),
                    ),
                  ],
                ),
              ),
              if (_dueDateSaving)
                const Padding(
                  padding: EdgeInsets.only(top: 4),
                  child: SizedBox(
                    width: 24,
                    height: 24,
                    child: CircularProgressIndicator(
                      strokeWidth: 2,
                      color: green,
                    ),
                  ),
                )
              else
                Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Icon(
                      Icons.edit_calendar_rounded,
                      color: green.withValues(alpha: 0.9),
                      size: 28,
                    ),
                    const SizedBox(height: 2),
                    Text(
                      'Edit',
                      style: TextStyle(
                        fontSize: 10,
                        fontWeight: FontWeight.w600,
                        color: green.withValues(alpha: 0.85),
                      ),
                    ),
                  ],
                ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _phoneContactTile(
    BuildContext context, {
    required String phone,
    required String? waUri,
  }) {
    return Material(
      color: const Color(0xFFF3F4F6),
      borderRadius: BorderRadius.circular(12),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 4),
        child: Row(
          children: [
            Expanded(
              child: InkWell(
                onTap: waUri == null
                    ? null
                    : () => _launchExternal(Uri.parse(waUri)),
                borderRadius: BorderRadius.circular(10),
                child: Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 12,
                    vertical: 12,
                  ),
                  child: Row(
                    children: [
                      Column(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Icon(
                            Icons.chat_outlined,
                            color: phone.isNotEmpty
                                ? FieldCollectorColors.primaryContainer
                                : FieldCollectorColors.onSurfaceVariant,
                          ),
                          const SizedBox(height: 2),
                          Text(
                            'Chat',
                            style: TextStyle(
                              fontSize: 10,
                              fontWeight: FontWeight.w600,
                              color: phone.isNotEmpty
                                  ? FieldCollectorColors.primaryContainer
                                  : FieldCollectorColors.onSurfaceVariant,
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(width: 12),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            const Text(
                              'WhatsApp',
                              style: TextStyle(
                                fontWeight: FontWeight.w700,
                                fontSize: 13,
                              ),
                            ),
                            const SizedBox(height: 2),
                            Text(
                              phone.isNotEmpty
                                  ? phone
                                  : 'Belum diisi — ketuk Edit untuk isi',
                              style: TextStyle(
                                fontSize: 13,
                                color: phone.isNotEmpty
                                    ? FieldCollectorColors.primaryContainer
                                    : FieldCollectorColors.onSurfaceVariant,
                                decoration: phone.isNotEmpty
                                    ? TextDecoration.underline
                                    : null,
                              ),
                            ),
                          ],
                        ),
                      ),
                      if (phone.isNotEmpty)
                        Icon(
                          Icons.open_in_new,
                          size: 18,
                          color: FieldCollectorColors.onSurfaceVariant
                              .withValues(alpha: 0.8),
                        ),
                    ],
                  ),
                ),
              ),
            ),
            InkWell(
              onTap: _phoneSaving ? null : _editPhone,
              borderRadius: BorderRadius.circular(10),
              child: Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: 12,
                  vertical: 10,
                ),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    _phoneSaving
                        ? const SizedBox(
                            width: 22,
                            height: 22,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Icon(
                            Icons.edit_outlined,
                            color: FieldCollectorColors.primaryContainer,
                          ),
                    const SizedBox(height: 2),
                    const Text(
                      'Edit',
                      style: TextStyle(
                        fontSize: 10,
                        fontWeight: FontWeight.w600,
                        color: FieldCollectorColors.primaryContainer,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _kv(String k, String v) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 6),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 120,
            child: Text(
              k,
              style: const TextStyle(
                fontSize: 12,
                color: FieldCollectorColors.onSurfaceVariant,
              ),
            ),
          ),
          Expanded(
            child: Text(
              v,
              style: const TextStyle(
                fontSize: 13,
                fontWeight: FontWeight.w600,
                color: FieldCollectorColors.onSurface,
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _sectionCard(
    BuildContext context, {
    required String title,
    required Widget child,
  }) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: FieldCollectorColors.surface,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: FieldCollectorColors.outlineVariant),
        boxShadow: const [
          BoxShadow(
            color: Color(0x0A000000),
            blurRadius: 4,
            offset: Offset(0, 1),
          ),
        ],
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            title.toUpperCase(),
            style: const TextStyle(
              fontSize: 10,
              fontWeight: FontWeight.w800,
              letterSpacing: 0.6,
              color: FieldCollectorColors.onSurfaceVariant,
            ),
          ),
          const SizedBox(height: 10),
          child,
        ],
      ),
    );
  }

  Widget _linkTile(
    BuildContext context, {
    required IconData icon,
    required String title,
    required String subtitle,
    required bool enabled,
    required VoidCallback? onTap,
  }) {
    return Material(
      color: const Color(0xFFF3F4F6),
      borderRadius: BorderRadius.circular(12),
      child: InkWell(
        onTap: enabled ? onTap : null,
        borderRadius: BorderRadius.circular(12),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 12),
          child: Row(
            children: [
              Icon(
                icon,
                color: enabled
                    ? FieldCollectorColors.primaryContainer
                    : FieldCollectorColors.onSurfaceVariant,
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      title,
                      style: const TextStyle(
                        fontWeight: FontWeight.w700,
                        fontSize: 13,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      subtitle,
                      style: TextStyle(
                        fontSize: 13,
                        color: enabled
                            ? FieldCollectorColors.primaryContainer
                            : FieldCollectorColors.onSurfaceVariant,
                        decoration: enabled ? TextDecoration.underline : null,
                      ),
                    ),
                  ],
                ),
              ),
              Icon(
                Icons.open_in_new,
                size: 18,
                color: FieldCollectorColors.onSurfaceVariant.withValues(
                  alpha: enabled ? 1 : 0.4,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _billingMonthTile(BuildContext context, Map<String, dynamic> monthRow) {
    final label = (monthRow['label']?.toString() ?? '').toUpperCase();
    final paid = monthRow['paid'] == true;
    final invNo = monthRow['invoice_number']?.toString().trim() ?? '';
    final due = monthRow['due_date']?.toString() ?? '';
    final amt = _coerceNum(monthRow['amount'])?.round() ?? 0;
    String dueLabel = '';
    if (due.isNotEmpty) {
      final d = DateTime.tryParse(due);
      dueLabel = d != null ? DateFormat('d MMMM yyyy', 'id_ID').format(d) : due;
    }

    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Material(
        color: Colors.white,
        borderRadius: BorderRadius.circular(12),
        child: InkWell(
          borderRadius: BorderRadius.circular(12),
          onTap: _monthActionLoading ? null : () => _onBillingMonthTap(monthRow),
          child: Container(
            padding: const EdgeInsets.fromLTRB(14, 12, 12, 12),
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: FieldCollectorColors.outlineVariant),
            ),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.center,
              children: [
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        label.isEmpty ? 'BULAN' : label,
                        style: const TextStyle(
                          fontWeight: FontWeight.w800,
                          fontSize: 14,
                          letterSpacing: 0.2,
                          height: 1.25,
                          color: Color(0xFF191C1D),
                        ),
                      ),
                      const SizedBox(height: 6),
                      Text(
                        'Kode Invoice: ${invNo.isEmpty ? '—' : invNo}',
                        style: const TextStyle(
                          fontSize: 12,
                          color: Color(0xFF43474E),
                          height: 1.4,
                        ),
                      ),
                      Text(
                        'Jatuh Tempo: ${dueLabel.isEmpty ? '—' : dueLabel}',
                        style: const TextStyle(
                          fontSize: 12,
                          color: Color(0xFF43474E),
                          height: 1.4,
                        ),
                      ),
                      Text(
                        'Nominal: ${amt > 0 ? _rupiah(amt) : '—'}',
                        style: const TextStyle(
                          fontSize: 12,
                          fontWeight: FontWeight.w700,
                          color: Color(0xFF191C1D),
                          height: 1.4,
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: 10),
                SizedBox(
                  width: 32,
                  height: 32,
                  child: Align(
                    alignment: Alignment.center,
                    child: paid
                        ? const Icon(
                            Icons.check_circle_rounded,
                            color: Color(0xFF16A34A),
                            size: 28,
                          )
                        : const Icon(
                            Icons.circle_outlined,
                            color: Color(0xFF9AA0A6),
                            size: 26,
                          ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
