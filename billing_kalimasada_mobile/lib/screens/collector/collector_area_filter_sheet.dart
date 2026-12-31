import 'package:flutter/material.dart';

import '../../theme/collector_colors.dart';

/// Sheet pilih wilayah. Mengembalikan `''` untuk semua wilayah, nama area,
/// atau `null` jika ditutup tanpa memilih.
Future<String?> showCollectorAreaFilterSheet(
  BuildContext context, {
  required List<Map<String, dynamic>> areas,
  required String selectedArea,
}) {
  final names = <String>[];
  final seen = <String>{};
  for (final row in areas) {
    final name = row['area']?.toString().trim() ?? '';
    if (name.isEmpty || !seen.add(name.toLowerCase())) continue;
    names.add(name);
  }
  names.sort((a, b) => a.toLowerCase().compareTo(b.toLowerCase()));

  return showModalBottomSheet<String>(
    context: context,
    isScrollControlled: true,
    backgroundColor: Colors.transparent,
    builder: (ctx) =>
        _CollectorAreaFilterSheet(areas: names, selectedArea: selectedArea),
  );
}

class _CollectorAreaFilterSheet extends StatefulWidget {
  const _CollectorAreaFilterSheet({
    required this.areas,
    required this.selectedArea,
  });

  final List<String> areas;
  final String selectedArea;

  @override
  State<_CollectorAreaFilterSheet> createState() =>
      _CollectorAreaFilterSheetState();
}

class _CollectorAreaFilterSheetState extends State<_CollectorAreaFilterSheet> {
  final _search = TextEditingController();

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  List<String> get _filtered {
    final q = _search.text.trim().toLowerCase();
    if (q.isEmpty) return widget.areas;
    return widget.areas
        .where((name) => name.toLowerCase().contains(q))
        .toList();
  }

  @override
  Widget build(BuildContext context) {
    final media = MediaQuery.of(context);
    final availableHeight = media.size.height - media.viewInsets.bottom;
    final maxHeight = availableHeight * 0.82;
    final filtered = _filtered;
    final selected = widget.selectedArea.trim();
    final showSearch = widget.areas.length >= 6;
    final query = _search.text.trim();

    final sheetHeight = widget.areas.length >= 6
        ? maxHeight
        : (maxHeight * 0.72).clamp(320.0, maxHeight).toDouble();

    return Padding(
      padding: EdgeInsets.only(bottom: media.viewInsets.bottom),
      child: Align(
        alignment: Alignment.bottomCenter,
        child: SizedBox(
          height: sheetHeight,
          child: Material(
            color: FieldCollectorColors.surface,
            borderRadius: const BorderRadius.vertical(top: Radius.circular(28)),
            clipBehavior: Clip.antiAlias,
            child: SafeArea(
              top: false,
              child: Column(
                children: [
                  const SizedBox(height: 10),
                  Container(
                    width: 42,
                    height: 4,
                    decoration: BoxDecoration(
                      color: const Color(0xFFD5DCE6),
                      borderRadius: BorderRadius.circular(999),
                    ),
                  ),
                  Padding(
                    padding: const EdgeInsets.fromLTRB(20, 16, 12, 8),
                    child: Row(
                      children: [
                        Container(
                          width: 44,
                          height: 44,
                          decoration: BoxDecoration(
                            color: const Color(0xFFE8EEF7),
                            borderRadius: BorderRadius.circular(14),
                          ),
                          child: const Icon(
                            Icons.map_rounded,
                            color: FieldCollectorColors.primaryContainer,
                          ),
                        ),
                        const SizedBox(width: 12),
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              const Text(
                                'Pilih wilayah',
                                style: TextStyle(
                                  fontSize: 18,
                                  fontWeight: FontWeight.w600,
                                  height: 1.25,
                                  letterSpacing: -0.1,
                                  color: FieldCollectorColors.primaryContainer,
                                ),
                              ),
                              const SizedBox(height: 3),
                              Text(
                                widget.areas.isEmpty
                                    ? 'Wilayah penugasan belum tersedia'
                                    : selected.isEmpty
                                    ? '${widget.areas.length} wilayah · Semua wilayah'
                                    : '${widget.areas.length} wilayah · $selected',
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  fontSize: 13,
                                  fontWeight: FontWeight.w500,
                                  height: 1.25,
                                  color: FieldCollectorColors.onSurfaceVariant
                                      .withValues(alpha: 0.88),
                                ),
                              ),
                            ],
                          ),
                        ),
                        IconButton(
                          tooltip: 'Tutup',
                          onPressed: () => Navigator.pop(context),
                          icon: const Icon(Icons.close_rounded),
                          color: FieldCollectorColors.onSurfaceVariant,
                        ),
                      ],
                    ),
                  ),
                  if (showSearch)
                    Padding(
                      padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
                      child: TextField(
                        controller: _search,
                        textInputAction: TextInputAction.search,
                        onChanged: (_) => setState(() {}),
                        style: const TextStyle(
                          fontSize: 15,
                          fontWeight: FontWeight.w500,
                          height: 1.25,
                          color: FieldCollectorColors.onSurface,
                        ),
                        decoration: InputDecoration(
                          hintText: 'Cari nama wilayah…',
                          hintStyle: TextStyle(
                            fontSize: 14,
                            fontWeight: FontWeight.w400,
                            color: FieldCollectorColors.onSurfaceVariant
                                .withValues(alpha: 0.7),
                          ),
                          prefixIcon: const Icon(
                            Icons.search_rounded,
                            size: 20,
                          ),
                          suffixIcon: query.isEmpty
                              ? null
                              : IconButton(
                                  tooltip: 'Hapus pencarian',
                                  onPressed: () {
                                    _search.clear();
                                    setState(() {});
                                  },
                                  icon: const Icon(
                                    Icons.close_rounded,
                                    size: 18,
                                  ),
                                ),
                          filled: true,
                          fillColor: const Color(0xFFF4F7FB),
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
                              color: FieldCollectorColors.primaryContainer
                                  .withValues(alpha: 0.28),
                            ),
                          ),
                        ),
                      ),
                    ),
                  if (query.isEmpty)
                    Padding(
                      padding: const EdgeInsets.fromLTRB(16, 4, 16, 4),
                      child: _AreaChoiceCard(
                        icon: Icons.public_rounded,
                        title: 'Semua wilayah',
                        subtitle: 'Tampilkan seluruh pelanggan',
                        selected: selected.isEmpty,
                        featured: true,
                        onTap: () => Navigator.pop(context, ''),
                      ),
                    ),
                  if (widget.areas.isNotEmpty)
                    Padding(
                      padding: const EdgeInsets.fromLTRB(20, 12, 20, 6),
                      child: Align(
                        alignment: Alignment.centerLeft,
                        child: Text(
                          query.isEmpty
                              ? 'Wilayah penugasan'
                              : '${filtered.length} hasil',
                          style: const TextStyle(
                            fontSize: 13,
                            fontWeight: FontWeight.w600,
                            height: 1.2,
                            color: FieldCollectorColors.onSurfaceVariant,
                          ),
                        ),
                      ),
                    ),
                  Expanded(
                    child: widget.areas.isEmpty
                        ? Padding(
                            padding: const EdgeInsets.fromLTRB(20, 8, 20, 16),
                            child: Text(
                              'Wilayah penugasan belum diatur di admin. Semua pelanggan dalam pool kolektor tetap ditampilkan.',
                              style: TextStyle(
                                fontSize: 14,
                                fontWeight: FontWeight.w400,
                                height: 1.45,
                                color: Colors.grey.shade700,
                              ),
                            ),
                          )
                        : filtered.isEmpty
                        ? Padding(
                            padding: const EdgeInsets.fromLTRB(20, 18, 20, 16),
                            child: Text(
                              'Tidak ada wilayah yang cocok dengan “$query”.',
                              textAlign: TextAlign.center,
                              style: TextStyle(
                                fontSize: 14,
                                fontWeight: FontWeight.w500,
                                height: 1.35,
                                color: FieldCollectorColors.onSurfaceVariant
                                    .withValues(alpha: 0.9),
                              ),
                            ),
                          )
                        : ListView.separated(
                            padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
                            itemCount: filtered.length,
                            separatorBuilder: (_, _) =>
                                const SizedBox(height: 8),
                            itemBuilder: (context, i) {
                              final name = filtered[i];
                              return _AreaChoiceCard(
                                icon: Icons.place_rounded,
                                title: name,
                                selected: selected == name,
                                onTap: () => Navigator.pop(context, name),
                              );
                            },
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

class _AreaChoiceCard extends StatelessWidget {
  const _AreaChoiceCard({
    required this.icon,
    required this.title,
    required this.selected,
    required this.onTap,
    this.subtitle,
    this.featured = false,
  });

  final IconData icon;
  final String title;
  final String? subtitle;
  final bool selected;
  final bool featured;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final bg = selected
        ? FieldCollectorColors.primaryContainer
        : featured
        ? const Color(0xFFE8EEF7)
        : const Color(0xFFF4F7FB);
    final fg = selected ? Colors.white : FieldCollectorColors.primaryContainer;
    final subFg = selected
        ? Colors.white.withValues(alpha: 0.78)
        : FieldCollectorColors.onSurfaceVariant;

    return Material(
      color: bg,
      borderRadius: BorderRadius.circular(18),
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(18),
        child: Ink(
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(18),
            border: Border.all(
              color: selected
                  ? FieldCollectorColors.primaryContainer
                  : const Color(0xFFD9E2EE),
            ),
          ),
          child: Padding(
            padding: EdgeInsets.fromLTRB(
              featured ? 14 : 12,
              featured ? 14 : 12,
              12,
              featured ? 14 : 12,
            ),
            child: Row(
              children: [
                Container(
                  width: featured ? 40 : 32,
                  height: featured ? 40 : 32,
                  decoration: BoxDecoration(
                    color: selected
                        ? Colors.white.withValues(alpha: 0.14)
                        : Colors.white,
                    borderRadius: BorderRadius.circular(featured ? 12 : 10),
                  ),
                  child: Icon(icon, size: featured ? 22 : 18, color: fg),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    mainAxisAlignment: MainAxisAlignment.center,
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        title,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: featured ? 16 : 15,
                          fontWeight: selected
                              ? FontWeight.w600
                              : featured
                              ? FontWeight.w600
                              : FontWeight.w500,
                          height: 1.25,
                          letterSpacing: featured ? -0.1 : 0.2,
                          color: selected
                              ? Colors.white
                              : FieldCollectorColors.onSurface,
                        ),
                      ),
                      if (subtitle != null) ...[
                        const SizedBox(height: 3),
                        Text(
                          subtitle!,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 13,
                            fontWeight: FontWeight.w400,
                            height: 1.25,
                            color: subFg,
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
                if (selected)
                  Icon(
                    Icons.check_circle_rounded,
                    size: featured ? 22 : 18,
                    color: Colors.white,
                  ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
