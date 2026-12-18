import { BUSINESS_THRESHOLDS } from '../business-thresholds.mjs';

// Kaiqi 2026-10-19 SVIP, 发货必读, 海卡专线 C7:C12 and C16:C17 (CNY/kg).
// Magnetic handling is a separate existing owner estimate, not a tariff-table row.
const rates = new Map([
  ['wood', [BUSINESS_THRESHOLDS.kaiqi_wood_or_bamboo_surcharge_cny_per_kg, '木竹制品']],
  ['magnetic', [BUSINESS_THRESHOLDS.kaiqi_magnetic_surcharge_cny_per_kg, '含磁估算']],
  ['steel_or_aluminum', [1, '钢铝制品']],
  ['textile', [1, '纺织品']],
  ['us_bedding', [0.5, '美线床品']],
  ['auto_parts', [0.5, '汽车配件']],
  ['solar_or_pen', [1, '太阳能产品或笔']],
  ['battery_or_hand_warmer', [1, '移动电源、纯电池或暖手宝']],
]);

// Wood and magnetic content already have their own yes/no/unknown fields in supplier inspections.
export const KAIQI_ADDITIONAL_CLASSES = Object.freeze([...rates.keys()].filter(id => id !== 'wood' && id !== 'magnetic'));

// Only normalized materials qualify. Leave mixed or conflicting prose to the investigator.
const materials = new Map([
  ...['aluminum', 'aluminium', 'aluminum alloy', 'aluminium alloy', 'steel', 'stainless steel',
    'alloy steel', 'carbon steel', '铝', '铝合金', '钢', '不锈钢'].map(value => [value, 'steel_or_aluminum']),
  ...['wood', 'hardwood', 'solid wood', 'bamboo', '木', '竹'].map(value => [value, 'wood']),
  ['textile', 'textile'], ['纺织品', 'textile'],
]);

export function kaiqiProductCharge(spec) {
  const classes = new Set(spec.kaiqi_product_classes ?? []);
  for (const value of [spec.material, spec.grade_or_material]) {
    const id = materials.get(String(value ?? '').trim().toLowerCase().replaceAll('_', ' '));
    if (id) classes.add(id);
  }
  if (spec.contains_magnet === true) classes.add('magnetic');
  if (spec.contains_wood_or_bamboo === true || (spec.is_wood_or_magnetic === true && !classes.has('magnetic'))) {
    classes.add('wood');
  }
  // The named US bedding rate supersedes the generic textile rate.
  if (classes.has('us_bedding')) classes.delete('textile');
  for (const id of classes) if (!rates.has(id)) throw new TypeError('Unknown Kaiqi product class: ' + id);
  const applicable = [...rates].filter(([id]) => classes.has(id)).sort((a, b) => b[1][0] - a[1][0]);
  const [id, [rate, label]] = applicable[0] ?? [null, [0, null]];
  const extra = applicable.slice(1).map(([, [value, name]]) => name + ' ¥' + value + '/kg');
  return { id, rate, label, risk: extra.length
    ? '凯琦按' + label + '计入 ¥' + rate + '/kg。' + extra.join('、') + ' 是否叠加待货代确认，暂未重复计入。' : null };
}
