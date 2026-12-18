/**
 * Countries and Indian states for the country selector and place search.
 *
 * IMPORTANT: the extents are APPROXIMATE and were written from memory. They exist only to fit the map view when a
 * person picks a place. They are not boundaries, are not authoritative, and imply no position on any border or
 * territorial claim (disputed areas are deliberately not given their own entries). Countries with distant
 * territories use their main area (the contiguous United States, metropolitan France, mainland Spain ...).
 * There is no general geocoder in this build: street, town and landmark search is not available.
 */
import type { BBox } from './types.ts';

export interface Place {
  /** "country:IN" or "region:IN-AP". */
  id: string;
  kind: 'country' | 'region';
  /** ISO 3166-1 alpha-2 for a country; the ISO 3166-2 code for a region. */
  code: string;
  name: string;
  parent: string | null;
  bbox: BBox;
}

type Row = readonly [code: string, name: string, west: number, south: number, east: number, north: number];

const COUNTRY_ROWS: readonly Row[] = [
  ['AF', 'Afghanistan', 60.5, 29.4, 74.9, 38.5], ['AL', 'Albania', 19.3, 39.6, 21.1, 42.7], ['DZ', 'Algeria', -8.7, 19.0, 12.0, 37.1],
  ['AD', 'Andorra', 1.4, 42.4, 1.8, 42.7], ['AO', 'Angola', 11.7, -18.1, 24.1, -4.4], ['AG', 'Antigua and Barbuda', -62.4, 16.9, -61.7, 17.8],
  ['AR', 'Argentina', -73.6, -55.1, -53.6, -21.8], ['AM', 'Armenia', 43.4, 38.8, 46.6, 41.3], ['AU', 'Australia', 112.9, -43.7, 153.6, -10.7],
  ['AT', 'Austria', 9.5, 46.4, 17.2, 49.0], ['AZ', 'Azerbaijan', 44.8, 38.4, 50.4, 41.9], ['BS', 'Bahamas', -79.5, 20.9, -72.7, 27.3],
  ['BH', 'Bahrain', 50.4, 25.8, 50.8, 26.3], ['BD', 'Bangladesh', 88.0, 20.7, 92.7, 26.6], ['BB', 'Barbados', -59.7, 13.0, -59.4, 13.4],
  ['BY', 'Belarus', 23.2, 51.3, 32.8, 56.2], ['BE', 'Belgium', 2.5, 49.5, 6.4, 51.5], ['BZ', 'Belize', -89.3, 15.9, -88.1, 18.5],
  ['BJ', 'Benin', 0.8, 6.2, 3.9, 12.4], ['BM', 'Bermuda', -64.9, 32.2, -64.6, 32.4], ['BT', 'Bhutan', 88.7, 26.7, 92.1, 28.4],
  ['BO', 'Bolivia', -69.6, -22.9, -57.5, -9.7], ['BA', 'Bosnia and Herzegovina', 15.7, 42.6, 19.6, 45.3], ['BW', 'Botswana', 20.0, -26.9, 29.4, -17.8],
  ['BR', 'Brazil', -74.0, -33.8, -34.8, 5.3], ['BN', 'Brunei', 114.1, 4.0, 115.4, 5.1], ['BG', 'Bulgaria', 22.4, 41.2, 28.6, 44.2],
  ['BF', 'Burkina Faso', -5.5, 9.4, 2.4, 15.1], ['BI', 'Burundi', 29.0, -4.5, 30.9, -2.3], ['CV', 'Cabo Verde', -25.4, 14.8, -22.7, 17.2],
  ['KH', 'Cambodia', 102.3, 10.4, 107.6, 14.7], ['CM', 'Cameroon', 8.5, 1.7, 16.2, 13.1], ['CA', 'Canada', -141.0, 41.7, -52.6, 83.1],
  ['KY', 'Cayman Islands', -81.5, 19.2, -79.7, 19.8], ['CF', 'Central African Republic', 14.4, 2.2, 27.5, 11.0], ['TD', 'Chad', 13.5, 7.4, 24.0, 23.5],
  ['CL', 'Chile', -75.6, -55.9, -66.4, -17.5], ['CN', 'China', 73.5, 18.2, 134.8, 53.6], ['CO', 'Colombia', -79.0, -4.2, -66.9, 12.5],
  ['KM', 'Comoros', 43.2, -12.4, 44.5, -11.4], ['CG', 'Congo', 11.2, -5.0, 18.7, 3.7], ['CD', 'Congo (Democratic Republic)', 12.2, -13.5, 31.3, 5.4],
  ['CR', 'Costa Rica', -85.9, 8.0, -82.5, 11.2], ['CI', "Côte d'Ivoire", -8.6, 4.3, -2.5, 10.7], ['HR', 'Croatia', 13.5, 42.4, 19.4, 46.6],
  ['CU', 'Cuba', -85.0, 19.8, -74.1, 23.3], ['CY', 'Cyprus', 32.3, 34.6, 34.6, 35.7], ['CZ', 'Czechia', 12.1, 48.6, 18.9, 51.1],
  ['DK', 'Denmark', 8.0, 54.5, 15.2, 57.8], ['DJ', 'Djibouti', 41.8, 10.9, 43.4, 12.7], ['DM', 'Dominica', -61.5, 15.2, -61.2, 15.6],
  ['DO', 'Dominican Republic', -72.0, 17.5, -68.3, 19.9], ['EC', 'Ecuador', -81.1, -5.0, -75.2, 1.7], ['EG', 'Egypt', 24.7, 22.0, 36.9, 31.7],
  ['SV', 'El Salvador', -90.1, 13.1, -87.7, 14.5], ['GQ', 'Equatorial Guinea', 5.6, -1.5, 11.4, 3.8], ['ER', 'Eritrea', 36.4, 12.4, 43.1, 18.0],
  ['EE', 'Estonia', 21.8, 57.5, 28.2, 59.7], ['SZ', 'Eswatini', 30.8, -27.3, 32.1, -25.7], ['ET', 'Ethiopia', 33.0, 3.4, 48.0, 14.9],
  ['FO', 'Faroe Islands', -7.7, 61.4, -6.2, 62.4], ['FJ', 'Fiji', 176.8, -20.7, 180.0, -12.5], ['FI', 'Finland', 20.5, 59.8, 31.6, 70.1],
  ['FR', 'France', -5.2, 41.3, 9.6, 51.1], ['PF', 'French Polynesia', -154.7, -27.7, -134.9, -7.8], ['GA', 'Gabon', 8.7, -3.9, 14.5, 2.3],
  ['GM', 'Gambia', -16.8, 13.1, -13.8, 13.8], ['GE', 'Georgia', 40.0, 41.0, 46.7, 43.6], ['DE', 'Germany', 5.9, 47.3, 15.0, 55.1],
  ['GH', 'Ghana', -3.3, 4.7, 1.2, 11.2], ['GR', 'Greece', 19.4, 34.8, 28.2, 41.8], ['GL', 'Greenland', -73.1, 59.7, -11.3, 83.7],
  ['GD', 'Grenada', -61.8, 11.99, -61.4, 12.3], ['GT', 'Guatemala', -92.2, 13.7, -88.2, 17.8], ['GN', 'Guinea', -15.1, 7.2, -7.6, 12.7],
  ['GW', 'Guinea-Bissau', -16.7, 10.9, -13.6, 12.7], ['GY', 'Guyana', -61.4, 1.2, -56.5, 8.6], ['HT', 'Haiti', -74.5, 18.0, -71.6, 20.1],
  ['HN', 'Honduras', -89.4, 12.9, -83.1, 16.5], ['HK', 'Hong Kong', 113.8, 22.1, 114.4, 22.6], ['HU', 'Hungary', 16.1, 45.7, 22.9, 48.6],
  ['IS', 'Iceland', -24.5, 63.3, -13.5, 66.6], ['IN', 'India', 68.1, 6.7, 97.4, 35.7], ['ID', 'Indonesia', 95.0, -11.0, 141.0, 6.1],
  ['IR', 'Iran', 44.0, 25.1, 63.3, 39.8], ['IQ', 'Iraq', 38.8, 29.1, 48.6, 37.4], ['IE', 'Ireland', -10.7, 51.4, -5.9, 55.4],
  ['IL', 'Israel', 34.2, 29.5, 35.9, 33.3], ['IT', 'Italy', 6.6, 36.6, 18.5, 47.1], ['JM', 'Jamaica', -78.4, 17.7, -76.2, 18.5],
  ['JP', 'Japan', 122.9, 24.0, 146.0, 45.6], ['JO', 'Jordan', 34.9, 29.2, 39.3, 33.4], ['KZ', 'Kazakhstan', 46.5, 40.6, 87.3, 55.4],
  ['KE', 'Kenya', 33.9, -4.7, 41.9, 5.0], ['XK', 'Kosovo', 20.0, 41.9, 21.8, 43.3], ['KW', 'Kuwait', 46.5, 28.5, 48.4, 30.1],
  ['KG', 'Kyrgyzstan', 69.3, 39.2, 80.3, 43.3], ['LA', 'Laos', 100.1, 13.9, 107.7, 22.5], ['LV', 'Latvia', 21.0, 55.7, 28.2, 58.1],
  ['LB', 'Lebanon', 35.1, 33.1, 36.6, 34.7], ['LS', 'Lesotho', 27.0, -30.7, 29.5, -28.6], ['LR', 'Liberia', -11.5, 4.3, -7.4, 8.6],
  ['LY', 'Libya', 9.4, 19.5, 25.2, 33.2], ['LI', 'Liechtenstein', 9.5, 47.0, 9.6, 47.3], ['LT', 'Lithuania', 20.9, 53.9, 26.8, 56.5],
  ['LU', 'Luxembourg', 5.7, 49.4, 6.5, 50.2], ['MO', 'Macao', 113.5, 22.1, 113.6, 22.2], ['MG', 'Madagascar', 43.2, -25.6, 50.5, -12.0],
  ['MW', 'Malawi', 32.7, -17.1, 35.9, -9.4], ['MY', 'Malaysia', 99.6, 0.9, 119.3, 7.4], ['MV', 'Maldives', 72.6, -0.7, 73.8, 7.1],
  ['ML', 'Mali', -12.2, 10.1, 4.3, 25.0], ['MT', 'Malta', 14.2, 35.8, 14.6, 36.1], ['MR', 'Mauritania', -17.1, 14.7, -4.8, 27.3],
  ['MU', 'Mauritius', 57.3, -20.6, 57.9, -19.9], ['MX', 'Mexico', -118.4, 14.5, -86.7, 32.7], ['MD', 'Moldova', 26.6, 45.5, 30.2, 48.5],
  ['MC', 'Monaco', 7.4, 43.7, 7.5, 43.8], ['MN', 'Mongolia', 87.7, 41.6, 119.9, 52.2], ['ME', 'Montenegro', 18.4, 41.9, 20.4, 43.6],
  ['MA', 'Morocco', -13.2, 27.6, -1.0, 35.9], ['MZ', 'Mozambique', 30.2, -26.9, 40.8, -10.5], ['MM', 'Myanmar', 92.2, 9.6, 101.2, 28.5],
  ['NA', 'Namibia', 11.7, -29.0, 25.3, -16.9], ['NP', 'Nepal', 80.1, 26.3, 88.2, 30.5], ['NL', 'Netherlands', 3.3, 50.7, 7.3, 53.6],
  ['NC', 'New Caledonia', 163.5, -22.8, 168.2, -19.5], ['NZ', 'New Zealand', 166.4, -47.3, 178.6, -34.4], ['NI', 'Nicaragua', -87.7, 10.7, -83.1, 15.0],
  ['NE', 'Niger', 0.2, 11.7, 16.0, 23.5], ['NG', 'Nigeria', 2.7, 4.2, 14.7, 13.9], ['KP', 'North Korea', 124.2, 37.7, 130.7, 43.0],
  ['MK', 'North Macedonia', 20.5, 40.9, 23.0, 42.4], ['NO', 'Norway', 4.6, 57.9, 31.1, 71.2], ['OM', 'Oman', 52.0, 16.6, 59.8, 26.4],
  ['PK', 'Pakistan', 60.9, 23.7, 77.8, 37.1], ['PS', 'Palestine', 34.2, 31.2, 35.6, 32.6], ['PA', 'Panama', -83.1, 7.2, -77.2, 9.7],
  ['PG', 'Papua New Guinea', 140.8, -11.7, 156.0, -1.3], ['PY', 'Paraguay', -62.6, -27.6, -54.3, -19.3], ['PE', 'Peru', -81.4, -18.4, -68.7, 0.0],
  ['PH', 'Philippines', 116.9, 4.6, 126.6, 21.1], ['PL', 'Poland', 14.1, 49.0, 24.2, 54.8], ['PT', 'Portugal', -9.5, 36.9, -6.2, 42.2],
  ['PR', 'Puerto Rico', -67.3, 17.9, -65.2, 18.5], ['QA', 'Qatar', 50.7, 24.5, 51.7, 26.2], ['RO', 'Romania', 20.3, 43.6, 29.7, 48.3],
  ['RU', 'Russia', 19.6, 41.2, 180.0, 81.9], ['RW', 'Rwanda', 28.9, -2.9, 30.9, -1.0], ['KN', 'Saint Kitts and Nevis', -62.9, 17.1, -62.5, 17.4],
  ['LC', 'Saint Lucia', -61.1, 13.7, -60.9, 14.1], ['VC', 'Saint Vincent and the Grenadines', -61.5, 12.5, -61.1, 13.4], ['WS', 'Samoa', -172.8, -14.1, -171.4, -13.4],
  ['SM', 'San Marino', 12.4, 43.9, 12.5, 44.0], ['ST', 'São Tomé and Príncipe', 6.5, 0.0, 7.5, 1.7], ['SA', 'Saudi Arabia', 34.6, 16.4, 55.7, 32.2],
  ['SN', 'Senegal', -17.6, 12.3, -11.4, 16.7], ['RS', 'Serbia', 18.8, 42.2, 23.0, 46.2], ['SC', 'Seychelles', 55.2, -4.9, 55.9, -4.5],
  ['SL', 'Sierra Leone', -13.3, 6.9, -10.3, 10.0], ['SG', 'Singapore', 103.6, 1.2, 104.1, 1.5], ['SK', 'Slovakia', 16.8, 47.7, 22.6, 49.6],
  ['SI', 'Slovenia', 13.4, 45.4, 16.6, 46.9], ['SB', 'Solomon Islands', 155.5, -11.9, 162.4, -6.6], ['SO', 'Somalia', 41.0, -1.7, 51.4, 12.0],
  ['ZA', 'South Africa', 16.4, -34.9, 32.9, -22.1], ['KR', 'South Korea', 125.0, 33.1, 129.6, 38.6], ['SS', 'South Sudan', 24.1, 3.5, 35.9, 12.2],
  ['ES', 'Spain', -9.4, 35.9, 3.4, 43.8], ['LK', 'Sri Lanka', 79.6, 5.9, 81.9, 9.9], ['SD', 'Sudan', 21.8, 8.7, 38.6, 22.2],
  ['SR', 'Suriname', -58.1, 1.8, -53.9, 6.0], ['SE', 'Sweden', 11.1, 55.3, 24.2, 69.1], ['CH', 'Switzerland', 5.9, 45.8, 10.5, 47.8],
  ['SY', 'Syria', 35.7, 32.3, 42.4, 37.3], ['TW', 'Taiwan', 120.0, 21.9, 122.0, 25.3], ['TJ', 'Tajikistan', 67.4, 36.7, 75.2, 41.1],
  ['TZ', 'Tanzania', 29.3, -11.8, 40.5, -1.0], ['TH', 'Thailand', 97.3, 5.6, 105.7, 20.5], ['TL', 'Timor-Leste', 124.0, -9.5, 127.4, -8.1],
  ['TG', 'Togo', -0.2, 6.1, 1.8, 11.1], ['TO', 'Tonga', -175.4, -21.5, -173.7, -18.5], ['TT', 'Trinidad and Tobago', -61.9, 10.0, -60.5, 11.4],
  ['TN', 'Tunisia', 7.5, 30.2, 11.6, 37.6], ['TR', 'Türkiye', 26.0, 35.8, 44.8, 42.1], ['TM', 'Turkmenistan', 52.4, 35.1, 66.7, 42.8],
  ['UG', 'Uganda', 29.6, -1.5, 35.0, 4.2], ['UA', 'Ukraine', 22.1, 44.4, 40.2, 52.4], ['AE', 'United Arab Emirates', 51.5, 22.6, 56.4, 26.1],
  ['GB', 'United Kingdom', -8.7, 49.9, 1.8, 60.9], ['US', 'United States', -125.0, 24.5, -66.9, 49.4], ['UY', 'Uruguay', -58.4, -35.0, -53.1, -30.1],
  ['UZ', 'Uzbekistan', 56.0, 37.2, 73.1, 45.6], ['VU', 'Vanuatu', 166.5, -20.3, 170.2, -13.0], ['VE', 'Venezuela', -73.4, 0.6, -59.8, 12.2],
  ['VN', 'Vietnam', 102.1, 8.6, 109.5, 23.4], ['EH', 'Western Sahara', -17.1, 20.8, -8.7, 27.7], ['YE', 'Yemen', 42.5, 12.1, 54.5, 19.0],
  ['ZM', 'Zambia', 22.0, -18.1, 33.7, -8.2], ['ZW', 'Zimbabwe', 25.2, -22.4, 33.1, -15.6],
];

/** Indian states and the capital territory, for people looking at India. Disputed areas are deliberately left out. */
const INDIA_ROWS: readonly Row[] = [
  ['IN-AP', 'Andhra Pradesh', 76.7, 12.6, 84.8, 19.9], ['IN-AS', 'Assam', 89.7, 24.1, 96.0, 28.2], ['IN-BR', 'Bihar', 83.3, 24.3, 88.3, 27.5],
  ['IN-DL', 'Delhi', 76.8, 28.4, 77.4, 28.9], ['IN-GJ', 'Gujarat', 68.1, 20.1, 74.5, 24.7], ['IN-KA', 'Karnataka', 74.0, 11.6, 78.6, 18.5],
  ['IN-KL', 'Kerala', 74.9, 8.2, 77.4, 12.8], ['IN-MP', 'Madhya Pradesh', 74.0, 21.1, 82.8, 26.9], ['IN-MH', 'Maharashtra', 72.6, 15.6, 80.9, 22.1],
  ['IN-OD', 'Odisha', 81.4, 17.8, 87.5, 22.6], ['IN-PB', 'Punjab', 73.9, 29.5, 76.9, 32.5], ['IN-RJ', 'Rajasthan', 69.5, 23.0, 78.3, 30.2],
  ['IN-TN', 'Tamil Nadu', 76.2, 8.0, 80.4, 13.6], ['IN-TG', 'Telangana', 77.2, 15.8, 81.8, 19.9], ['IN-UP', 'Uttar Pradesh', 77.1, 23.9, 84.7, 30.4],
  ['IN-WB', 'West Bengal', 85.8, 21.5, 89.9, 27.2],
];

export const PLACES: readonly Place[] = [
  ...COUNTRY_ROWS.map(([code, name, w, s, e, n]): Place => ({ id: `country:${code}`, kind: 'country', code, name, parent: null, bbox: [w, s, e, n] })),
  ...INDIA_ROWS.map(([code, name, w, s, e, n]): Place => ({ id: `region:${code}`, kind: 'region', code, name, parent: 'IN', bbox: [w, s, e, n] })),
];

const BY_ID = new Map(PLACES.map((p) => [p.id, p] as const));
export const COUNTRIES: readonly Place[] = PLACES.filter((p) => p.kind === 'country');

export function placeById(id: string): Place | undefined {
  return BY_ID.get(id);
}

/** Lower-case and strip accents so "Cote d'Ivoire" finds "Côte d'Ivoire". */
function fold(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

export interface PlaceHit {
  place: Place;
  score: number;
}

/** Match a name or code. Exact code or name first, then prefixes, then substrings. */
export function findPlaces(query: string, limit = 10): PlaceHit[] {
  const needle = fold(query.trim());
  if (needle.length < 2) return [];
  const hits: PlaceHit[] = [];
  for (const place of PLACES) {
    const name = fold(place.name);
    const code = fold(place.code);
    let score = 0;
    if (name === needle || code === needle) score = 100;
    else if (name.startsWith(needle)) score = 85;
    else if (name.split(/[^a-z0-9]+/).some((w) => w.startsWith(needle))) score = 70;
    else if (name.includes(needle)) score = 50;
    if (score > 0) hits.push({ place, score: place.kind === 'region' ? score - 5 : score });
  }
  hits.sort((a, b) => b.score - a.score || a.place.name.localeCompare(b.place.name));
  return hits.slice(0, Math.max(1, limit));
}

export function bboxCentre(b: BBox): { lon: number; lat: number } {
  const lon = b[0] <= b[2] ? (b[0] + b[2]) / 2 : ((b[0] + b[2] + 360) / 2 + 540) % 360 - 180;
  return { lon, lat: (b[1] + b[3]) / 2 };
}
