import 'package:flutter/material.dart';

import '../../theme/collector_colors.dart';

/// Gaya pill status pembayaran — dipakai bersama oleh kartu pelanggan & prioritas dashboard.
class CollectorPaymentStatusBadgeStyle {
  const CollectorPaymentStatusBadgeStyle({
    required this.label,
    required this.background,
    required this.foreground,
    required this.border,
  });

  final String label;
  final Color background;
  final Color foreground;
  final Color border;

  Widget buildPill({double fontSize = 11}) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
      decoration: BoxDecoration(
        color: background,
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: border),
      ),
      child: Text(
        label,
        style: TextStyle(
          fontSize: fontSize,
          fontWeight: FontWeight.w700,
          height: 1.1,
          color: foreground,
          letterSpacing: 0.1,
        ),
      ),
    );
  }
}

/// Prioritas: Nonaktif → Isolir → Lunas (periode) → Baru (belum pernah invoice)
/// → Belum bayar (unpaid periode) → Lunas (historis, tidak ada tagihan periode).
CollectorPaymentStatusBadgeStyle collectorPaymentBadgeFor({
  required bool isIsolirAccount,
  required String paymentStatus,
  bool isInactiveAccount = false,
  String? lifetimePaymentStatus,
}) {
  if (isInactiveAccount) {
    return CollectorPaymentStatusBadgeStyle(
      label: 'Nonaktif',
      background: FieldCollectorColors.statNonaktifBg,
      foreground: FieldCollectorColors.statNonaktifIcon,
      border: FieldCollectorColors.statNonaktifIcon.withValues(alpha: 0.35),
    );
  }
  final ps = paymentStatus.toLowerCase();
  final life = (lifetimePaymentStatus ?? paymentStatus).toLowerCase();
  if (isIsolirAccount) {
    return CollectorPaymentStatusBadgeStyle(
      label: 'Isolir',
      background: FieldCollectorColors.statIsolirBg,
      foreground: FieldCollectorColors.statIsolirIcon,
      border: FieldCollectorColors.statIsolirIcon.withValues(alpha: 0.35),
    );
  }
  if (ps == 'paid') {
    return CollectorPaymentStatusBadgeStyle(
      label: 'Lunas',
      background: FieldCollectorColors.statLunasBg,
      foreground: FieldCollectorColors.statLunasIcon,
      border: FieldCollectorColors.statLunasIcon.withValues(alpha: 0.35),
    );
  }
  // "Baru" = belumpunya tagihan sama sekali (lifetime), tetap tampil meski filter bulan aktif.
  if (life == 'no_invoice') {
    return CollectorPaymentStatusBadgeStyle(
      label: 'Baru',
      background: FieldCollectorColors.statBaruBg,
      foreground: FieldCollectorColors.statBaruIcon,
      border: FieldCollectorColors.statBaruIcon.withValues(alpha: 0.35),
    );
  }
  if (ps == 'unpaid' || ps == 'overdue') {
    return CollectorPaymentStatusBadgeStyle(
      label: 'Belum bayar',
      background: FieldCollectorColors.statBelumBg,
      foreground: FieldCollectorColors.statBelumIcon,
      border: FieldCollectorColors.statBelumIcon.withValues(alpha: 0.35),
    );
  }
  // Periode tanpa tagihan, tetapi pernah lunas di periode lain.
  if (life == 'paid') {
    return CollectorPaymentStatusBadgeStyle(
      label: 'Lunas',
      background: FieldCollectorColors.statLunasBg,
      foreground: FieldCollectorColors.statLunasIcon,
      border: FieldCollectorColors.statLunasIcon.withValues(alpha: 0.35),
    );
  }
  return CollectorPaymentStatusBadgeStyle(
    label: 'Belum bayar',
    background: FieldCollectorColors.statBelumBg,
    foreground: FieldCollectorColors.statBelumIcon,
    border: FieldCollectorColors.statBelumIcon.withValues(alpha: 0.35),
  );
}

/// Warna nominal besar di kartu (sama logika di pelanggan & prioritas).
Color collectorPaymentAmountHeadlineColor({
  required bool isIsolirAccount,
  required String paymentStatus,
  bool isInactiveAccount = false,
  String? lifetimePaymentStatus,
}) {
  if (isInactiveAccount) return FieldCollectorColors.onSurfaceVariant;
  if (isIsolirAccount) return FieldCollectorColors.onSurface;
  final ps = paymentStatus.toLowerCase();
  final life = (lifetimePaymentStatus ?? paymentStatus).toLowerCase();
  if (ps == 'paid') return FieldCollectorColors.onSurfaceVariant;
  if (life == 'no_invoice') return FieldCollectorColors.onSurfaceVariant;
  if (ps == 'overdue') return FieldCollectorColors.summaryOverdue;
  return FieldCollectorColors.onSurface;
}
