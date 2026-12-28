import { BUSINESS_THRESHOLDS } from '../../src/business-thresholds.mjs';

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

export function kaiqiProductCharge(materialClasses) {
  const classes = new Set(materialClasses);
  if (classes.has('us_bedding')) classes.delete('textile');
  if ([...classes].some((id) => !rates.has(id))) return null;
  // Charge the highest confirmed class only. Verify stacking with the carrier separately.
  const applicable = [...rates].filter(([id]) => classes.has(id)).sort((a, b) => b[1][0] - a[1][0]);
  const [id, [rate, label]] = applicable[0] ?? [null, [0, null]];
  const extra = applicable.slice(1).map(([, [value, name]]) => name + ' ¥' + value + '/kg');
  return {
    id,
    rate,
    label,
    risk: extra.length
      ? '凯琦按' + label + '计入 ¥' + rate + '/kg。' + extra.join('、') + ' 是否叠加待货代确认，暂未重复计入。'
      : null,
  };
}
