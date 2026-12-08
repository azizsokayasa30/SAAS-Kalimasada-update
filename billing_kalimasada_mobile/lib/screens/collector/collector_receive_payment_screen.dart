import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;
import 'package:image_picker/image_picker.dart';
import 'package:intl/intl.dart';
import 'package:provider/provider.dart';

import '../../services/api_client.dart';
import '../../store/collector_provider.dart';
import '../../theme/collector_colors.dart';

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

int _parseNonNegativeInt(String raw) {
  final d = raw.replaceAll(RegExp(r'[^0-9]'), '');
  if (d.isEmpty) return 0;
  return int.tryParse(d) ?? 0;
}

/// Nama bulan tagihan dari created_at / due_date (contoh: "Desember 2026").
String _invoiceMonthLabel(Map<String, dynamic> inv) {
  final raw = (inv['created_at'] ?? inv['due_date'])?.toString().trim() ?? '';
  if (raw.isEmpty) return '';
  final d = DateTime.tryParse(raw.length >= 10 ? raw.substring(0, 10) : raw);
  if (d == null) return '';
  return DateFormat('MMMM yyyy', 'id_ID').format(d);
}

/// Terima pembayaran — setara `/collector/payment?customer_id=…` dengan tema Field Collector.
class CollectorReceivePaymentScreen extends StatefulWidget {
  const CollectorReceivePaymentScreen({
    super.key,
    required this.customerId,
    this.customerSnapshot,
    this.preselectInvoiceIds = const [],
    this.billYear,
    this.billMonth,
    this.billAmount,
    this.billLabel,
    this.billPackageName,
  });

  final int customerId;
  final Map<String, dynamic>? customerSnapshot;
  /// Invoice yang sudah ada (mis. unpaid lama) — auto-terpilih.
  final List<int> preselectInvoiceIds;
  /// Periode dari tap kalender — invoice belum dibuat sampai bayar.
  final int? billYear;
  final int? billMonth;
  final num? billAmount;
  final String? billLabel;
  final String? billPackageName;

  @override
  State<CollectorReceivePaymentScreen> createState() => _CollectorReceivePaymentScreenState();
}

class _CollectorReceivePaymentScreenState extends State<CollectorReceivePaymentScreen> {
  final _discount = TextEditingController();
  final _manualGross = TextEditingController();
  final _notes = TextEditingController();
  final _picker = ImagePicker();

  List<Map<String, dynamic>> _invoices = [];
  final Set<int> _selectedIds = {};
  bool _loadingInvoices = true;
  String? _invoiceError;
  String _method = 'cash';
  XFile? _proof;
  bool _submitting = false;
  bool _paymentSucceeded = false;

  /// 0 = hanya tagihan terpilih; 1–12 = bayar di muka dari bulan acuan.
  int _prepaidMonths = 0;
  bool _loadingPrepaid = false;
  String? _prepaidError;
  Map<String, dynamic>? _prepaidPreview;
  /// Invoice yang baru di-ensure untuk rentang bayar di muka / kalender.
  late List<int> _ensuredFocusIds = [...widget.preselectInvoiceIds];

  /// Checklist nama bulan (mode masuk dari kalender).
  List<Map<String, dynamic>> _monthChoices = [];
  final Set<String> _checkedMonthKeys = {};
  bool _loadingMonthChoices = false;
  bool _togglingMonth = false;

  /// Mode tap kalender: fokus satu bulan, invoice dibuat saat bayar.
  bool get _monthFocusMode =>
      widget.billYear != null &&
      widget.billMonth != null &&
      widget.billMonth! >= 1 &&
      widget.billMonth! <= 12;

  String get _pendingMonthLabel {
    final raw = widget.billLabel?.trim() ?? '';
    if (raw.isNotEmpty) return raw;
    final y = widget.billYear;
    final m = widget.billMonth;
    if (y == null || m == null) return '';
    try {
      return DateFormat('MMMM yyyy', 'id_ID').format(DateTime(y, m, 1));
    } catch (_) {
      return '$m/$y';
    }
  }

  String _periodKey(int year, int month) =>
      '$year-${month.toString().padLeft(2, '0')}';

  String? _invoicePeriodKey(Map<String, dynamic> inv) {
    final rawDt =
        (inv['created_at'] ?? inv['due_date'])?.toString().trim() ?? '';
    if (rawDt.length < 7) return null;
    final d = DateTime.tryParse(
      rawDt.length >= 10 ? rawDt.substring(0, 10) : rawDt,
    );
    if (d == null) return null;
    return _periodKey(d.year, d.month);
  }

  Set<String> _focusPeriodKeys() {
    if (_monthFocusMode && _checkedMonthKeys.isNotEmpty) {
      return {..._checkedMonthKeys};
    }
    final keys = <String>{};
    final count = _prepaidMonths >= 1 ? _prepaidMonths : 1;
    int y;
    int m;
    if (_monthFocusMode) {
      y = widget.billYear!;
      m = widget.billMonth!;
    } else {
      final now = DateTime.now();
      y = now.year;
      m = now.month;
    }
    for (var i = 0; i < count; i++) {
      keys.add(_periodKey(y, m));
      m += 1;
      if (m > 12) {
        m = 1;
        y += 1;
      }
    }
    return keys;
  }

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) async {
      if (!mounted) return;
      final col = context.read<CollectorProvider>();
      if (col.me == null) col.fetchMe();
      if (_monthFocusMode) {
        await _initMonthChoices();
      } else {
        await _loadInvoices();
      }
    });
  }

  Future<void> _initMonthChoices() async {
    if (!_monthFocusMode) return;
    setState(() => _loadingMonthChoices = true);
    try {
      final cal = await context.read<CollectorProvider>().fetchCustomerBillingCalendar(
        widget.customerId,
      );
      final startY = widget.billYear!;
      final startM = widget.billMonth!;
      final defaultAmt = (widget.billAmount ??
              _coerceNum(widget.customerSnapshot?['package_price']) ??
              _coerceNum(cal?['amount_per_month']) ??
              0)
          .round();
      final byKey = <String, Map<String, dynamic>>{};
      final rawMonths = cal?['months'];
      if (rawMonths is List) {
        for (final e in rawMonths) {
          if (e is! Map) continue;
          final y = _coerceNum(e['year'])?.toInt();
          final m = _coerceNum(e['month'])?.toInt();
          if (y == null || m == null) continue;
          byKey[_periodKey(y, m)] = Map<String, dynamic>.from(e);
        }
      }

      final choices = <Map<String, dynamic>>[];
      var y = startY;
      var m = startM;
      final endY = _coerceNum(cal?['end_year'])?.toInt() ?? 2027;
      while (y < endY || (y == endY && m <= 12)) {
        final key = _periodKey(y, m);
        final row = byKey[key];
        final paid = row?['paid'] == true;
        final label = row?['label']?.toString() ??
            DateFormat('MMMM yyyy', 'id_ID').format(DateTime(y, m, 1));
        final amt = _coerceNum(row?['amount'])?.round() ?? defaultAmt;
        final invId = int.tryParse(row?['invoice_id']?.toString() ?? '');
        choices.add({
          'key': key,
          'year': y,
          'month': m,
          'label': label,
          'amount': amt,
          'paid': paid,
          'invoice_id': invId,
        });
        m += 1;
        if (m > 12) {
          m = 1;
          y += 1;
        }
        if (y > endY) break;
      }

      final startKey = _periodKey(startY, startM);
      _checkedMonthKeys
        ..clear()
        ..add(startKey);
      if (!mounted) return;
      setState(() {
        _monthChoices = choices;
        _loadingMonthChoices = false;
      });
      await _syncCheckedMonths();
    } catch (e) {
      if (!mounted) return;
      setState(() => _loadingMonthChoices = false);
      await _loadInvoices();
    }
  }

  Map<String, dynamic>? _choiceByKey(String key) {
    for (final c in _monthChoices) {
      if (c['key']?.toString() == key) return c;
    }
    return null;
  }

  Future<void> _syncCheckedMonths() async {
    if (!_monthFocusMode) return;
    final col = context.read<CollectorProvider>();
    final ids = <int>[...widget.preselectInvoiceIds];
    for (final key in _checkedMonthKeys) {
      final choice = _choiceByKey(key);
      if (choice == null || choice['paid'] == true) continue;
      final existingId = int.tryParse(choice['invoice_id']?.toString() ?? '');
      if (existingId != null && existingId > 0) {
        ids.add(existingId);
        continue;
      }
      final y = _coerceNum(choice['year'])?.toInt();
      final m = _coerceNum(choice['month'])?.toInt();
      if (y == null || m == null) continue;
      final ensured = await col.ensureMonthInvoice(
        widget.customerId,
        year: y,
        month: m,
      );
      final id = int.tryParse(ensured.data?['id']?.toString() ?? '');
      if (id != null && id > 0) {
        ids.add(id);
        choice['invoice_id'] = id;
        if ((ensured.data?['invoice_number']) != null) {
          choice['invoice_number'] = ensured.data!['invoice_number'];
        }
      }
    }
    if (!mounted) return;
    setState(() {
      _ensuredFocusIds = ids.toSet().toList();
    });
    await _loadInvoices();
  }

  Future<void> _onMonthChoiceToggle(Map<String, dynamic> choice, bool? checked) async {
    if (_submitting || _togglingMonth) return;
    if (choice['paid'] == true) return;
    final key = choice['key']?.toString() ?? '';
    if (key.isEmpty) return;
    final want = checked == true;
    if (want == _checkedMonthKeys.contains(key)) return;

    setState(() => _togglingMonth = true);
    if (want) {
      _checkedMonthKeys.add(key);
    } else {
      // Minimal satu bulan tetap terpilih.
      if (_checkedMonthKeys.length <= 1) {
        setState(() => _togglingMonth = false);
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Pilih minimal satu bulan.')),
        );
        return;
      }
      _checkedMonthKeys.remove(key);
    }
    setState(() {});
    await _syncCheckedMonths();
    if (mounted) setState(() => _togglingMonth = false);
  }

  String get _monthFilterSummary {
    final labels = <String>[];
    for (final c in _monthChoices) {
      final key = c['key']?.toString() ?? '';
      if (!_checkedMonthKeys.contains(key)) continue;
      final raw = c['label']?.toString().trim() ?? '';
      if (raw.isEmpty) continue;
      labels.add(raw);
    }
    if (labels.isEmpty) return 'Pilih bulan';
    if (labels.length == 1) return labels.first;
    if (labels.length <= 3) return labels.join(', ');
    return '${labels.length} bulan dipilih';
  }

  Future<void> _openMonthFilterSheet() async {
    if (_submitting || _loadingMonthChoices || _monthChoices.isEmpty) return;
    final draft = {..._checkedMonthKeys};

    final applied = await showModalBottomSheet<Set<String>>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.white,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(16)),
      ),
      builder: (ctx) {
        return StatefulBuilder(
          builder: (ctx, setSheet) {
            return SafeArea(
              child: Padding(
                padding: EdgeInsets.fromLTRB(
                  16,
                  12,
                  16,
                  MediaQuery.paddingOf(ctx).bottom + 16,
                ),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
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
                    const SizedBox(height: 12),
                    const Text(
                      'Filter bulan',
                      style: TextStyle(fontWeight: FontWeight.w800, fontSize: 16),
                    ),
                    const SizedBox(height: 4),
                    const Text(
                      'Centang bulan yang mau dibayar.',
                      style: TextStyle(
                        fontSize: 12,
                        color: FieldCollectorColors.onSurfaceVariant,
                      ),
                    ),
                    const SizedBox(height: 8),
                    ConstrainedBox(
                      constraints: BoxConstraints(
                        maxHeight: MediaQuery.sizeOf(ctx).height * 0.5,
                      ),
                      child: ListView.separated(
                        shrinkWrap: true,
                        itemCount: _monthChoices.length,
                        separatorBuilder: (_, __) => const Divider(height: 1),
                        itemBuilder: (_, i) {
                          final choice = _monthChoices[i];
                          final key = choice['key']?.toString() ?? '';
                          final paid = choice['paid'] == true;
                          final label =
                              (choice['label']?.toString() ?? '').toUpperCase();
                          final amt = _coerceNum(choice['amount'])?.round() ?? 0;
                          final checked = paid || draft.contains(key);
                          return InkWell(
                            onTap: paid
                                ? null
                                : () {
                                    setSheet(() {
                                      if (checked) {
                                        if (draft.length > 1) draft.remove(key);
                                      } else {
                                        draft.add(key);
                                      }
                                    });
                                  },
                            child: Padding(
                              padding: const EdgeInsets.symmetric(vertical: 10),
                              child: Row(
                                crossAxisAlignment: CrossAxisAlignment.center,
                                children: [
                                  SizedBox(
                                    width: 28,
                                    height: 28,
                                    child: paid
                                        ? const Icon(
                                            Icons.check_circle_rounded,
                                            color: Color(0xFF16A34A),
                                            size: 26,
                                          )
                                        : Icon(
                                            checked
                                                ? Icons.check_circle_rounded
                                                : Icons.circle_outlined,
                                            color: checked
                                                ? FieldCollectorColors
                                                    .primaryContainer
                                                : FieldCollectorColors
                                                    .outlineVariant,
                                            size: 26,
                                          ),
                                  ),
                                  const SizedBox(width: 12),
                                  Expanded(
                                    child: Column(
                                      crossAxisAlignment:
                                          CrossAxisAlignment.start,
                                      children: [
                                        Text(
                                          label,
                                          style: TextStyle(
                                            fontWeight: FontWeight.w800,
                                            fontSize: 13,
                                            letterSpacing: 0.2,
                                            color: paid
                                                ? FieldCollectorColors
                                                    .onSurfaceVariant
                                                : const Color(0xFF191C1D),
                                          ),
                                        ),
                                        const SizedBox(height: 2),
                                        Text(
                                          paid
                                              ? 'Nominal: ${_rupiah(amt)} · lunas'
                                              : 'Nominal: ${_rupiah(amt)}',
                                          style: const TextStyle(
                                            fontSize: 12,
                                            fontWeight: FontWeight.w600,
                                            color: Color(0xFF43474E),
                                            height: 1.35,
                                          ),
                                        ),
                                      ],
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          );
                        },
                      ),
                    ),
                    const SizedBox(height: 12),
                    FilledButton(
                      style: FilledButton.styleFrom(
                        backgroundColor: FieldCollectorColors.primaryContainer,
                        foregroundColor: Colors.white,
                        padding: const EdgeInsets.symmetric(vertical: 14),
                      ),
                      onPressed: () => Navigator.pop(ctx, draft),
                      child: const Text('Terapkan'),
                    ),
                  ],
                ),
              ),
            );
          },
        );
      },
    );

    if (!mounted || applied == null) return;
    if (applied.isEmpty) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Pilih minimal satu bulan.')),
      );
      return;
    }
    final same = applied.length == _checkedMonthKeys.length &&
        applied.every(_checkedMonthKeys.contains);
    if (same) return;

    setState(() {
      _togglingMonth = true;
      _checkedMonthKeys
        ..clear()
        ..addAll(applied);
    });
    await _syncCheckedMonths();
    if (mounted) setState(() => _togglingMonth = false);
  }

  @override
  void dispose() {
    _discount.dispose();
    _manualGross.dispose();
    _notes.dispose();
    super.dispose();
  }

  num _grossFromSelectedInvoices() {
    num sum = 0;
    for (final inv in _invoices) {
      final id = _coerceNum(inv['id'])?.toInt();
      if (id == null || !_selectedIds.contains(id)) continue;
      sum += _coerceNum(inv['amount']) ?? 0;
    }
    return sum;
  }

  /// Total sebelum diskon: bayar di muka (preview) atau tagihan terpilih / manual.
  num _grossBeforeDiscount() {
    if (_monthFocusMode) {
      final selectedSum = _grossFromSelectedInvoices();
      if (selectedSum > 0) return selectedSum;
      num fromChoices = 0;
      for (final c in _monthChoices) {
        final key = c['key']?.toString() ?? '';
        if (!_checkedMonthKeys.contains(key) || c['paid'] == true) continue;
        fromChoices += _coerceNum(c['amount']) ?? 0;
      }
      if (fromChoices > 0) return fromChoices;
      return widget.billAmount ??
          _coerceNum(widget.customerSnapshot?['package_price']) ??
          0;
    }
    if (_prepaidMonths >= 1) {
      final previewTotal = _coerceNum(_prepaidPreview?['payable_total']);
      if (previewTotal != null) return previewTotal;
      final per = _coerceNum(widget.customerSnapshot?['package_price']) ?? 0;
      return per * _prepaidMonths;
    }
    if (_invoices.isNotEmpty) return _grossFromSelectedInvoices();
    return _parseNonNegativeInt(_manualGross.text);
  }

  Future<void> _loadPrepaidPreview() async {
    if (_prepaidMonths < 1) {
      setState(() {
        _prepaidPreview = null;
        _prepaidError = null;
        _loadingPrepaid = false;
        _ensuredFocusIds = [...widget.preselectInvoiceIds];
      });
      await _loadInvoices();
      return;
    }
    setState(() {
      _loadingPrepaid = true;
      _prepaidError = null;
    });
    try {
      final qs = StringBuffer(
        '/api/mobile-adapter/collector/customer-prepaid-preview/${widget.customerId}?months=$_prepaidMonths',
      );
      if (_monthFocusMode) {
        qs.write('&start_year=${widget.billYear}&start_month=${widget.billMonth}');
      }
      final r = await ApiClient.get(qs.toString());
      final body = ApiClient.decodeJsonObject(r, debugLabel: 'collector/prepaid-preview');
      if (!mounted) return;
      if (r.statusCode != 200 || body['success'] != true || body['data'] is! Map) {
        setState(() {
          _prepaidError = body['message']?.toString() ?? 'Gagal preview bayar di muka';
          _prepaidPreview = null;
          _loadingPrepaid = false;
        });
        return;
      }
      final preview = Map<String, dynamic>.from(body['data'] as Map);

      // Langsung buat invoice agar kode muncul di daftar tagihan.
      final ensured = await context.read<CollectorProvider>().ensurePrepaidInvoices(
        widget.customerId,
        months: _prepaidMonths,
        startYear: _monthFocusMode ? widget.billYear : null,
        startMonth: _monthFocusMode ? widget.billMonth : null,
      );
      if (!mounted) return;
      if (ensured.error != null) {
        setState(() {
          _prepaidPreview = preview;
          _prepaidError = ensured.error;
          _loadingPrepaid = false;
        });
        return;
      }
      final ids = <int>[];
      final rawIds = ensured.data?['invoice_ids'];
      if (rawIds is List) {
        for (final v in rawIds) {
          final id = int.tryParse(v.toString());
          if (id != null && id > 0) ids.add(id);
        }
      }
      setState(() {
        _prepaidPreview = preview;
        _ensuredFocusIds = ids;
        _loadingPrepaid = false;
        _prepaidError = null;
      });
      _clampDiscountToGross();
      await _loadInvoices();
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _prepaidError = e.toString();
        _prepaidPreview = null;
        _loadingPrepaid = false;
      });
    }
  }

  int _discountParsedClamped() {
    final gross = _grossBeforeDiscount().round();
    final d = _parseNonNegativeInt(_discount.text);
    return d > gross ? gross : d;
  }

  int _finalPaymentAmount() {
    final g = _grossBeforeDiscount().round();
    final d = _discountParsedClamped();
    final n = g - d;
    return n < 0 ? 0 : n;
  }

  Future<void> _loadInvoices() async {
    setState(() {
      _loadingInvoices = true;
      _invoiceError = null;
    });
    try {
      final r = await ApiClient.get(
        '/api/mobile-adapter/collector/customer-invoices/${widget.customerId}',
      );
      final body = ApiClient.decodeJsonObject(r, debugLabel: 'collector/invoices');
      if (r.statusCode == 200 && body['success'] == true) {
        final raw = body['data'];
        final list = <Map<String, dynamic>>[];
        if (raw is List) {
          for (final e in raw) {
            if (e is Map) list.add(Map<String, dynamic>.from(e));
          }
        }
        final allIds = list
            .map((m) => _coerceNum(m['id'])?.toInt())
            .whereType<int>()
            .toList();
        final prefer = <int>{
          ...widget.preselectInvoiceIds,
          ..._ensuredFocusIds,
        }.where(allIds.contains).toList();
        // Mode kalender / prepaid: tampilkan invoice rentang bulan yang dipilih.
        var visible = list;
        if (_monthFocusMode || _prepaidMonths >= 1) {
          final focusKeys = _focusPeriodKeys();
          visible = list.where((inv) {
            final id = _coerceNum(inv['id'])?.toInt();
            if (id != null && prefer.contains(id)) return true;
            final key = _invoicePeriodKey(inv);
            return key != null && focusKeys.contains(key);
          }).toList();
          // Urutkan naik menurut periode.
          visible.sort((a, b) {
            final ka = _invoicePeriodKey(a) ?? '';
            final kb = _invoicePeriodKey(b) ?? '';
            return ka.compareTo(kb);
          });
        }
        final visibleIds = visible
            .map((m) => _coerceNum(m['id'])?.toInt())
            .whereType<int>()
            .toList();
        _selectedIds
          ..clear()
          ..addAll(
            prefer.isNotEmpty
                ? prefer.where(visibleIds.contains)
                : ((_monthFocusMode || _prepaidMonths >= 1) ? visibleIds : allIds),
          );
        _invoices =
            (_monthFocusMode || _prepaidMonths >= 1) ? visible : list;
        _clampDiscountToGross();
      } else {
        _invoiceError = body['message']?.toString() ?? 'Gagal memuat tagihan';
        _invoices = [];
      }
    } catch (e) {
      _invoiceError = e.toString();
      _invoices = [];
    } finally {
      if (mounted) setState(() => _loadingInvoices = false);
    }
  }

  void _clampDiscountToGross() {
    final gross = _grossBeforeDiscount().round();
    final d = _parseNonNegativeInt(_discount.text);
    if (d > gross) {
      _discount.text = gross > 0 ? gross.toString() : '';
    }
  }

  double _commissionRateFromMe(Map<String, dynamic>? me) {
    final r = _coerceNum(me?['commission_rate']);
    if (r == null) return 5;
    final d = r.toDouble();
    if (d < 0 || d > 100) return 5;
    return d;
  }

  num _commissionPreview(double ratePct) {
    final amt = _finalPaymentAmount();
    return (amt * ratePct) / 100;
  }

  Future<void> _pickProof() async {
    final src = await showModalBottomSheet<ImageSource>(
      context: context,
      builder: (ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            ListTile(
              leading: const Icon(Icons.photo_camera),
              title: const Text('Kamera'),
              onTap: () => Navigator.pop(ctx, ImageSource.camera),
            ),
            ListTile(
              leading: const Icon(Icons.photo_library_outlined),
              title: const Text('Galeri'),
              onTap: () => Navigator.pop(ctx, ImageSource.gallery),
            ),
          ],
        ),
      ),
    );
    if (src == null) return;
    final x = await _picker.pickImage(source: src, maxWidth: 1600, imageQuality: 85);
    if (x != null && mounted) setState(() => _proof = x);
  }

  Future<void> _submit() async {
    if (_paymentSucceeded || _submitting) return;
    if (_prepaidMonths >= 1) {
      if (_loadingPrepaid) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Tunggu preview bayar di muka selesai.')),
        );
        return;
      }
      if (_prepaidError != null || _prepaidPreview == null) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(_prepaidError ?? 'Preview bayar di muka belum siap.')),
        );
        return;
      }
      final payable = _coerceNum(_prepaidPreview?['payable_total'])?.round() ?? 0;
      if (payable <= 0) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Semua bulan yang dipilih sudah lunas.')),
        );
        return;
      }
    } else if (_monthFocusMode && _selectedIds.isEmpty) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Centang minimal satu bulan yang mau dibayar.')),
      );
      return;
    } else if (!_monthFocusMode && _invoices.isNotEmpty && _selectedIds.isEmpty) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Pilih minimal satu tagihan, atau aktifkan bayar di muka.')),
      );
      return;
    }
    final finalAmt = _finalPaymentAmount();
    if (finalAmt <= 0) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Jumlah pembayaran harus lebih dari 0 (periksa tagihan / nominal / diskon).')),
      );
      return;
    }
    if (_method == 'transfer' && _proof == null) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Unggah bukti transfer.')),
      );
      return;
    }

    setState(() => _submitting = true);
    try {
      // Mode bayar di muka / bulan kalender: server yang siapkan invoice saat bayar.
      final idsForSubmit = _prepaidMonths >= 1
          ? <String>[]
          : _selectedIds.map((e) => e.toString()).toList();
      final idsJson = jsonEncode(idsForSubmit);
      final disc = _discountParsedClamped();
      // Kirim bulan acuan kalender (satu bulan ATAU titik mulai bayar di muka).
      final useBillPeriod = _monthFocusMode &&
          (_prepaidMonths >= 1 || idsForSubmit.isEmpty);
      final fields = <String, String>{
        'customer_id': widget.customerId.toString(),
        'payment_amount': finalAmt.toString(),
        'discount_amount': disc.toString(),
        'payment_method': _method,
        'notes': _notes.text.trim(),
        'invoice_ids': idsJson,
        if (_prepaidMonths >= 1) 'prepaid_months': _prepaidMonths.toString(),
        if (useBillPeriod) ...{
          'bill_year': widget.billYear!.toString(),
          'bill_month': widget.billMonth!.toString(),
        },
      };
      final files = <http.MultipartFile>[];
      if (_method == 'transfer' && _proof != null) {
        final p = _proof!;
        final bytes = await p.readAsBytes();
        var fname = p.name.trim();
        if (fname.isEmpty) {
          fname = 'bukti_transfer.jpg';
        } else if (!fname.contains('.')) {
          fname = '$fname.jpg';
        }
        files.add(http.MultipartFile.fromBytes('payment_proof', bytes, filename: fname));
      }
      final resp = await ApiClient.postMultipart(
        '/api/mobile-adapter/collector/payment',
        fields,
        files: files,
      );
      final body = ApiClient.decodeJsonObject(resp, debugLabel: 'collector/payment');
      if (!mounted) return;
      if (resp.statusCode == 200 && body['success'] == true) {
        _paymentSucceeded = true;
        context.read<CollectorProvider>().bumpCustomersReload();
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(body['message']?.toString() ?? 'Pembayaran tersimpan')),
        );
        final paidIds = <int>[];
        final rawIds = body['paid_invoice_ids'];
        if (rawIds is List) {
          for (final v in rawIds) {
            final id = int.tryParse(v.toString());
            if (id != null && id > 0) paidIds.add(id);
          }
        }
        if (paidIds.isEmpty) {
          paidIds.addAll(_selectedIds);
        }
        Navigator.of(context).pop(<String, dynamic>{
          'success': true,
          'paid_invoice_ids': paidIds,
        });
        return;
      }
      final errMsg = body['message']?.toString() ?? 'Gagal menyimpan';
      final isDuplicate = resp.statusCode == 409 ||
          errMsg.toLowerCase().contains('sudah lunas') ||
          errMsg.toLowerCase().contains('tidak diduplikasi');
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            isDuplicate
                ? '$errMsg\nTutup layar ini dan refresh daftar — jangan kirim ulang.'
                : errMsg,
          ),
          duration: Duration(seconds: isDuplicate ? 6 : 4),
        ),
      );
      if (isDuplicate) {
        context.read<CollectorProvider>().bumpCustomersReload();
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              'Gagal mengirim: $e\nJika ragu, refresh daftar tagihan sebelum mencoba lagi.',
            ),
            duration: const Duration(seconds: 6),
          ),
        );
      }
    } finally {
      if (mounted && !_paymentSucceeded) setState(() => _submitting = false);
    }
  }

  List<Widget> _buildPrepaidPeriodTiles() {
    final raw = _prepaidPreview?['periods'];
    final periods = raw is List ? raw.whereType<Map>().toList() : const <Map>[];
    if (periods.isEmpty) {
      return [
        const Text(
          'Tidak ada periode tagihan.',
          style: TextStyle(color: FieldCollectorColors.onSurfaceVariant),
        ),
      ];
    }
    return [
      for (final p in periods)
        _buildPendingMonthTile(
          label: p['label']?.toString() ?? '',
          amount: (_coerceNum(p['amount']) ?? 0).round(),
          packageName: widget.billPackageName,
          alreadyPaid: p['will_charge'] != true,
          existingInvoice: p['invoice_id'] != null && p['will_create'] != true,
        ),
    ];
  }

  Widget _buildPendingMonthTile({
    required String label,
    required int amount,
    String? packageName,
    bool alreadyPaid = false,
    bool existingInvoice = false,
  }) {
    final invoiceHint = alreadyPaid
        ? 'sudah lunas'
        : (existingInvoice ? 'pakai invoice yang ada' : 'menyiapkan…');
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Container(
        width: double.infinity,
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
        decoration: BoxDecoration(
          color: Colors.white,
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: FieldCollectorColors.outlineVariant),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              label.toUpperCase(),
              style: TextStyle(
                fontWeight: FontWeight.w800,
                fontSize: 14,
                letterSpacing: 0.2,
                color: alreadyPaid
                    ? FieldCollectorColors.onSurfaceVariant
                    : FieldCollectorColors.primaryContainer,
              ),
            ),
            const SizedBox(height: 6),
            Text(
              'Kode Invoice: $invoiceHint',
              style: const TextStyle(
                fontSize: 12,
                color: FieldCollectorColors.onSurfaceVariant,
                height: 1.35,
              ),
            ),
            if ((packageName ?? '').trim().isNotEmpty)
              Text(
                packageName!.trim(),
                style: const TextStyle(
                  fontSize: 12,
                  color: FieldCollectorColors.onSurfaceVariant,
                ),
              ),
            const SizedBox(height: 4),
            Text(
              alreadyPaid ? '${_rupiah(amount)} (lunas)' : _rupiah(amount),
              style: TextStyle(
                fontWeight: FontWeight.w800,
                fontSize: 15,
                color: alreadyPaid
                    ? FieldCollectorColors.onSurfaceVariant
                    : FieldCollectorColors.onSurface,
              ),
            ),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final me = context.watch<CollectorProvider>().me;
    final ratePct = _commissionRateFromMe(me);
    final snap = widget.customerSnapshot;
    final name = snap?['name']?.toString() ?? 'Pelanggan';
    final phone = snap?['phone']?.toString() ?? '';
    final addr = snap?['address']?.toString() ?? '';
    const bg = FieldCollectorColors.background;
    final finalPay = _finalPaymentAmount();

    // Rute push tidak mewarisi Theme dari _CollectorTabs — hanya MaterialApp (dark).
    // Tanpa Theme.light di sini, onSurface putih sehingga teks hilang di kartu/field putih.
    return Theme(
      data: ThemeData(
        useMaterial3: true,
        brightness: Brightness.light,
        scaffoldBackgroundColor: bg,
        colorScheme: ColorScheme.fromSeed(
          seedColor: FieldCollectorColors.primaryContainer,
          brightness: Brightness.light,
        ).copyWith(
          surface: Colors.white,
          onSurface: FieldCollectorColors.onSurface,
          onSurfaceVariant: FieldCollectorColors.onSurfaceVariant,
        ),
        appBarTheme: const AppBarTheme(
          backgroundColor: Colors.white,
          foregroundColor: FieldCollectorColors.primaryContainer,
          surfaceTintColor: Colors.transparent,
          elevation: 0,
          titleTextStyle: TextStyle(
            color: FieldCollectorColors.primaryContainer,
            fontWeight: FontWeight.w800,
            fontSize: 18,
          ),
          iconTheme: IconThemeData(color: FieldCollectorColors.primaryContainer),
        ),
      ),
      child: Scaffold(
        backgroundColor: bg,
        appBar: AppBar(
          title: const Text('Terima pembayaran'),
          bottom: const PreferredSize(preferredSize: Size.fromHeight(1), child: Divider(height: 1)),
        ),
        body: ListView(
          padding: const EdgeInsets.fromLTRB(16, 16, 16, 32),
          children: [
          Container(
            padding: const EdgeInsets.all(16),
            decoration: BoxDecoration(
              color: Colors.white,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: FieldCollectorColors.outlineVariant),
              boxShadow: const [BoxShadow(color: Color(0x0A000000), blurRadius: 6, offset: Offset(0, 2))],
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(name, style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 17)),
                const SizedBox(height: 6),
                Text('ID: ${widget.customerId}', style: const TextStyle(fontSize: 12, color: FieldCollectorColors.onSurfaceVariant)),
                if (phone.isNotEmpty) ...[
                  const SizedBox(height: 4),
                  Text(phone, style: const TextStyle(fontSize: 13, color: FieldCollectorColors.onSurfaceVariant)),
                ],
                if (addr.isNotEmpty) ...[
                  const SizedBox(height: 8),
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      const Icon(Icons.location_on_outlined, size: 16, color: FieldCollectorColors.onSurfaceVariant),
                      const SizedBox(width: 6),
                      Expanded(
                        child: Text(addr, style: const TextStyle(fontSize: 13, color: FieldCollectorColors.onSurfaceVariant, height: 1.35)),
                      ),
                    ],
                  ),
                ],
              ],
            ),
          ),
          const SizedBox(height: 16),
          if (_monthFocusMode) ...[
            const Text('Pilih bulan', style: TextStyle(fontWeight: FontWeight.w700, fontSize: 14)),
            const SizedBox(height: 6),
            const Text(
              'Filter bulan yang mau dibayar. Invoice dibuat otomatis untuk bulan terpilih.',
              style: TextStyle(fontSize: 12, color: FieldCollectorColors.onSurfaceVariant, height: 1.35),
            ),
            const SizedBox(height: 8),
            if (_loadingMonthChoices || _togglingMonth)
              const Padding(
                padding: EdgeInsets.all(16),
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
            else
              Material(
                color: Colors.white,
                borderRadius: BorderRadius.circular(12),
                child: InkWell(
                  borderRadius: BorderRadius.circular(12),
                  onTap: _submitting ? null : _openMonthFilterSheet,
                  child: Container(
                    padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 14),
                    decoration: BoxDecoration(
                      borderRadius: BorderRadius.circular(12),
                      border: Border.all(color: FieldCollectorColors.outlineVariant),
                    ),
                    child: Row(
                      children: [
                        const Icon(
                          Icons.filter_list_rounded,
                          size: 20,
                          color: FieldCollectorColors.primaryContainer,
                        ),
                        const SizedBox(width: 10),
                        Expanded(
                          child: Text(
                            _monthFilterSummary,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              fontWeight: FontWeight.w700,
                              fontSize: 14,
                            ),
                          ),
                        ),
                        const Icon(
                          Icons.keyboard_arrow_down_rounded,
                          color: FieldCollectorColors.onSurfaceVariant,
                        ),
                      ],
                    ),
                  ),
                ),
              ),
          ] else ...[
            const Text('Bayar di muka', style: TextStyle(fontWeight: FontWeight.w700, fontSize: 14)),
            const SizedBox(height: 6),
            const Text(
              'Contoh: pilih 3 bulan → langsung dibuat 3 kode invoice (satu per bulan), lalu dilunasi sekaligus.',
              style: TextStyle(fontSize: 12, color: FieldCollectorColors.onSurfaceVariant, height: 1.35),
            ),
            const SizedBox(height: 8),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
              decoration: BoxDecoration(
                color: Colors.white,
                borderRadius: BorderRadius.circular(12),
                border: Border.all(color: FieldCollectorColors.outlineVariant),
              ),
              child: DropdownButtonHideUnderline(
                child: DropdownButton<int>(
                  isExpanded: true,
                  value: _prepaidMonths,
                  items: [
                    const DropdownMenuItem(
                      value: 0,
                      child: Text('Tidak — hanya tagihan terpilih'),
                    ),
                    for (var m = 1; m <= 12; m++)
                      DropdownMenuItem(
                        value: m,
                        child: Text(
                          m == 1 ? '1 bulan (bulan ini)' : '$m bulan dari bulan ini',
                        ),
                      ),
                  ],
                  onChanged: _submitting
                      ? null
                      : (v) {
                          if (v == null) return;
                          setState(() => _prepaidMonths = v);
                          _loadPrepaidPreview();
                        },
                ),
              ),
            ),
            if (_prepaidMonths >= 1) ...[
              const SizedBox(height: 8),
              if (_loadingPrepaid)
                const Padding(
                  padding: EdgeInsets.all(12),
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
              else if (_prepaidError != null)
                Padding(
                  padding: const EdgeInsets.all(8),
                  child: Text(_prepaidError!, style: const TextStyle(color: Colors.red, fontSize: 12)),
                )
              else if (_prepaidPreview != null) ...[
                Container(
                  width: double.infinity,
                  padding: const EdgeInsets.all(12),
                  decoration: BoxDecoration(
                    color: const Color(0xFFF0F7FF),
                    borderRadius: BorderRadius.circular(12),
                    border: Border.all(color: FieldCollectorColors.outlineVariant),
                  ),
                  child: Text(
                    'Total bayar di muka: ${_rupiah(_coerceNum(_prepaidPreview!['payable_total']))}',
                    style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 14),
                  ),
                ),
              ],
            ],
          ],
          const SizedBox(height: 16),
          Text(
            _monthFocusMode
                ? 'Detail invoice terpilih'
                : (_prepaidMonths >= 1
                    ? 'Rincian bulan bayar di muka'
                    : 'Tagihan belum lunas'),
            style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 14),
          ),
          const SizedBox(height: 8),
          if (_loadingInvoices ||
              _loadingMonthChoices ||
              _togglingMonth ||
              (_prepaidMonths >= 1 && _loadingPrepaid))
            const Padding(
              padding: EdgeInsets.all(24),
              child: Center(child: CircularProgressIndicator(color: FieldCollectorColors.primaryContainer)),
            )
          else if (_invoiceError != null)
            Padding(
              padding: const EdgeInsets.all(12),
              child: Column(
                children: [
                  Text(_invoiceError!, textAlign: TextAlign.center),
                  TextButton(onPressed: _loadInvoices, child: const Text('Coba lagi')),
                ],
              ),
            )
          else if (_invoices.isEmpty && _prepaidMonths >= 1 && _prepaidPreview != null)
            ..._buildPrepaidPeriodTiles()
          else if (_monthFocusMode && _invoices.isEmpty)
            _buildPendingMonthTile(
              label: _pendingMonthLabel,
              amount: (widget.billAmount ??
                      _coerceNum(widget.customerSnapshot?['package_price']) ??
                      0)
                  .round(),
              packageName: widget.billPackageName,
            )
          else if (_invoices.isEmpty)
            Container(
              width: double.infinity,
              padding: const EdgeInsets.all(20),
              decoration: BoxDecoration(
                color: Colors.white,
                borderRadius: BorderRadius.circular(12),
                border: Border.all(color: FieldCollectorColors.outlineVariant),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Text(
                    'Tidak ada tagihan unpaid. Anda bisa mencatat setoran manual: isi nominal di bawah, lalu simpan.',
                    style: TextStyle(fontSize: 13, color: FieldCollectorColors.onSurfaceVariant, height: 1.35),
                  ),
                  const SizedBox(height: 12),
                  TextField(
                    controller: _manualGross,
                    keyboardType: TextInputType.number,
                    inputFormatters: [FilteringTextInputFormatter.digitsOnly],
                    decoration: InputDecoration(
                      labelText: 'Nominal sebelum diskon (Rp)',
                      filled: true,
                      fillColor: Colors.white,
                      border: OutlineInputBorder(borderRadius: BorderRadius.circular(12)),
                    ),
                    onChanged: (_) {
                      _clampDiscountToGross();
                      setState(() {});
                    },
                  ),
                ],
              ),
            )
          else
            ..._invoices.map((inv) {
              final id = _coerceNum(inv['id'])?.toInt() ?? 0;
              final invNo = inv['invoice_number']?.toString() ?? 'INV-$id';
              final pkg = inv['package_name']?.toString() ?? '—';
              final monthLabel = _invoiceMonthLabel(inv);
              final amount = _coerceNum(inv['amount'])?.round() ?? 0;
              final sel = _selectedIds.contains(id);
              return Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: Material(
                  color: Colors.white,
                  borderRadius: BorderRadius.circular(12),
                  child: InkWell(
                    borderRadius: BorderRadius.circular(12),
                    onTap: () {
                      setState(() {
                        if (sel) {
                          _selectedIds.remove(id);
                        } else {
                          _selectedIds.add(id);
                        }
                        _clampDiscountToGross();
                      });
                    },
                    child: Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                      child: Row(
                        children: [
                          Checkbox(
                            value: sel,
                            activeColor: FieldCollectorColors.primaryContainer,
                            onChanged: (v) {
                              setState(() {
                                if (v == true) {
                                  _selectedIds.add(id);
                                } else {
                                  _selectedIds.remove(id);
                                }
                                _clampDiscountToGross();
                              });
                            },
                          ),
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                if (monthLabel.isNotEmpty)
                                  Text(
                                    monthLabel.toUpperCase(),
                                    style: const TextStyle(
                                      fontWeight: FontWeight.w800,
                                      fontSize: 13,
                                      letterSpacing: 0.2,
                                      color: FieldCollectorColors.primaryContainer,
                                    ),
                                  ),
                                Text(invNo, style: const TextStyle(fontWeight: FontWeight.w700)),
                                Text(pkg, style: const TextStyle(fontSize: 12, color: FieldCollectorColors.onSurfaceVariant)),
                              ],
                            ),
                          ),
                          Text(_rupiah(amount), style: const TextStyle(fontWeight: FontWeight.w800)),
                        ],
                      ),
                    ),
                  ),
                ),
              );
            }),
          const SizedBox(height: 20),
          Text(
            'Total tagihan: ${_rupiah(_grossBeforeDiscount())}',
            style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: FieldCollectorColors.onSurfaceVariant),
          ),
          const SizedBox(height: 8),
          TextField(
            controller: _discount,
            keyboardType: TextInputType.number,
            inputFormatters: [FilteringTextInputFormatter.digitsOnly],
            decoration: InputDecoration(
              labelText: 'Diskon (Rp)',
              hintText: '0',
              helperText: 'Jumlah pembayaran = total tagihan terpilih (atau nominal manual) − diskon',
              filled: true,
              fillColor: Colors.white,
              border: OutlineInputBorder(borderRadius: BorderRadius.circular(12)),
            ),
            onChanged: (_) {
              _clampDiscountToGross();
              setState(() {});
            },
          ),
          const SizedBox(height: 8),
          const Text('Metode pembayaran', style: TextStyle(fontWeight: FontWeight.w600, fontSize: 13)),
          const Padding(
            padding: EdgeInsets.only(top: 4, bottom: 4),
            child: Text(
              'Tunai wajib disetor ke kasir. Transfer langsung ke kantor (tidak masuk setoran).',
              style: TextStyle(fontSize: 11, color: FieldCollectorColors.onSurfaceVariant),
            ),
          ),
          Container(
            decoration: BoxDecoration(
              color: Colors.white,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: FieldCollectorColors.outlineVariant),
            ),
            child: Column(
              children: [
                RadioListTile<String>(
                  title: const Text('Tunai'),
                  value: 'cash',
                  groupValue: _method,
                  activeColor: FieldCollectorColors.primaryContainer,
                  onChanged: (v) {
                    if (v == null) return;
                    setState(() {
                      _method = v;
                      _proof = null;
                    });
                  },
                ),
                const Divider(height: 1),
                RadioListTile<String>(
                  title: const Text('Transfer bank'),
                  value: 'transfer',
                  groupValue: _method,
                  activeColor: FieldCollectorColors.primaryContainer,
                  onChanged: (v) {
                    if (v == null) return;
                    setState(() => _method = v);
                  },
                ),
                const Divider(height: 1),
                RadioListTile<String>(
                  title: const Text('Lainnya'),
                  value: 'other',
                  groupValue: _method,
                  activeColor: FieldCollectorColors.primaryContainer,
                  onChanged: (v) {
                    if (v == null) return;
                    setState(() {
                      _method = v;
                      _proof = null;
                    });
                  },
                ),
              ],
            ),
          ),
          const SizedBox(height: 12),
          Container(
            width: double.infinity,
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 16),
            decoration: BoxDecoration(
              color: Colors.white,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: FieldCollectorColors.outlineVariant),
            ),
            child: Row(
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: [
                const Text('Jumlah pembayaran', style: TextStyle(fontWeight: FontWeight.w700, fontSize: 15)),
                Text(
                  _rupiah(finalPay),
                  style: const TextStyle(fontWeight: FontWeight.w900, fontSize: 17, color: FieldCollectorColors.primaryContainer),
                ),
              ],
            ),
          ),
          if (_method == 'transfer') ...[
            const SizedBox(height: 12),
            OutlinedButton.icon(
              onPressed: _pickProof,
              icon: const Icon(Icons.add_a_photo_outlined),
              label: Text(_proof == null ? 'Unggah bukti transfer' : 'Ganti foto: ${_proof!.name}'),
              style: OutlinedButton.styleFrom(
                foregroundColor: FieldCollectorColors.primaryContainer,
                side: const BorderSide(color: FieldCollectorColors.outlineVariant),
                minimumSize: const Size.fromHeight(48),
              ),
            ),
          ],
          const SizedBox(height: 16),
          TextField(
            controller: _notes,
            maxLines: 3,
            decoration: InputDecoration(
              labelText: 'Catatan (opsional)',
              filled: true,
              fillColor: Colors.white,
              alignLabelWithHint: true,
              border: OutlineInputBorder(borderRadius: BorderRadius.circular(12)),
            ),
          ),
          const SizedBox(height: 16),
          Container(
            width: double.infinity,
            padding: const EdgeInsets.all(14),
            decoration: BoxDecoration(
              color: const Color(0xFFFFF8E6),
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: const Color(0xFFFFE082)),
            ),
            child: Row(
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: [
                const Text('Estimasi komisi Anda', style: TextStyle(fontWeight: FontWeight.w600, fontSize: 13)),
                Text(
                  _rupiah(_commissionPreview(ratePct).round()),
                  style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 16, color: Color(0xFF856404)),
                ),
              ],
            ),
          ),
          const SizedBox(height: 20),
          FilledButton(
            onPressed: _submitting ? null : _submit,
            style: FilledButton.styleFrom(
              backgroundColor: FieldCollectorColors.primaryContainer,
              foregroundColor: Colors.white,
              padding: const EdgeInsets.symmetric(vertical: 16),
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
            ),
            child: _submitting
                ? const SizedBox(height: 22, width: 22, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white))
                : const Text('Simpan pembayaran', style: TextStyle(fontWeight: FontWeight.w700, fontSize: 16)),
          ),
        ],
      ),
      ),
    );
  }
}
