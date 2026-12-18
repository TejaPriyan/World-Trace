/** Code tables from ITU-R M.1371 (AIS). Labels are looked up, never guessed; unknown codes stay unlabelled. */

export function shipTypeLabel(code: number | null): string | null {
  if (code === null || !Number.isInteger(code) || code < 20 || code > 99) return null;
  if (code <= 29) return 'Wing in ground craft';
  switch (code) {
    case 30:
      return 'Fishing';
    case 31:
    case 32:
      return 'Towing';
    case 33:
      return 'Dredging or underwater operations';
    case 34:
      return 'Diving operations';
    case 35:
      return 'Military operations';
    case 36:
      return 'Sailing';
    case 37:
      return 'Pleasure craft';
    case 50:
      return 'Pilot vessel';
    case 51:
      return 'Search and rescue vessel';
    case 52:
      return 'Tug';
    case 53:
      return 'Port tender';
    case 54:
      return 'Anti-pollution equipment';
    case 55:
      return 'Law enforcement vessel';
    case 58:
      return 'Medical transport';
    case 59:
      return 'Non-combatant ship';
    default:
      break;
  }
  if (code >= 40 && code <= 49) return 'High-speed craft';
  if (code >= 60 && code <= 69) return 'Passenger ship';
  if (code >= 70 && code <= 79) return 'Cargo ship';
  if (code >= 80 && code <= 89) return 'Tanker';
  if (code >= 90) return 'Other type';
  return null;
}

const NAV_STATUS: readonly string[] = [
  'Under way using engine',
  'At anchor',
  'Not under command',
  'Restricted manoeuvrability',
  'Constrained by her draught',
  'Moored',
  'Aground',
  'Engaged in fishing',
  'Under way sailing',
  'Reserved (HSC)',
  'Reserved (WIG)',
  'Power-driven vessel towing astern',
  'Power-driven vessel pushing ahead or towing alongside',
  'Reserved',
  'AIS-SART, MOB-AIS or EPIRB-AIS active',
  'Not defined',
];

export function navStatusLabel(code: number | null): string | null {
  if (code === null || !Number.isInteger(code) || code < 0 || code > 15) return null;
  return NAV_STATUS[code] ?? null;
}
