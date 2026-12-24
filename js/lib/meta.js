// Presentation metadata for markets: readable names, category, and the
// colours of the generated monogram badge. Nothing here is fetched: badges
// are drawn from the symbol so the app ships no third-party logos.

const NAMES = {
  BTC: 'Bitcoin', ETH: 'Ethereum', SOL: 'Solana', XRP: 'XRP', DOGE: 'Dogecoin', BNB: 'BNB',
  ADA: 'Cardano', AVAX: 'Avalanche', LINK: 'Chainlink', DOT: 'Polkadot', LTC: 'Litecoin',
  BCH: 'Bitcoin Cash', TRX: 'TRON', NEAR: 'NEAR', UNI: 'Uniswap', AAVE: 'Aave', ATOM: 'Cosmos',
  APT: 'Aptos', ARB: 'Arbitrum', OP: 'Optimism', SUI: 'Sui', SEI: 'Sei', TIA: 'Celestia',
  INJ: 'Injective', FIL: 'Filecoin', ICP: 'Internet Computer', HBAR: 'Hedera', XLM: 'Stellar',
  ALGO: 'Algorand', ETC: 'Ethereum Classic', POL: 'Polygon', HYPE: 'Hyperliquid', TAO: 'Bittensor',
  ENA: 'Ethena', LDO: 'Lido', CRV: 'Curve', COMP: 'Compound', DYDX: 'dYdX', PENDLE: 'Pendle',
  ONDO: 'Ondo', JUP: 'Jupiter', JTO: 'Jito', PYTH: 'Pyth', WLD: 'Worldcoin', WIF: 'dogwifhat',
  TRUMP: 'Official Trump', PENGU: 'Pudgy Penguins', POPCAT: 'Popcat', MOODENG: 'Moo Deng',
  FARTCOIN: 'Fartcoin', PNUT: 'Peanut the Squirrel', BRETT: 'Brett', TURBO: 'Turbo', MEME: 'Memecoin',
  PEOPLE: 'ConstitutionDAO', SHIB: 'Shiba Inu', '1000SHIB': 'Shiba Inu ×1000', '1000PEPE': 'Pepe ×1000',
  '1000BONK': 'Bonk ×1000', '1000MOG': 'Mog ×1000', BOME: 'Book of Meme', SPX: 'SPX6900',
  RENDER: 'Render', FET: 'Fetch.ai', VIRTUAL: 'Virtuals', AIXBT: 'aixbt', GRASS: 'Grass', IP: 'Story',
  KAS: 'Kaspa', RUNE: 'THORChain', SAND: 'The Sandbox', AXS: 'Axie Infinity', STRK: 'Starknet',
  ZRO: 'LayerZero', ZEC: 'Zcash', DASH: 'Dash', QNT: 'Quant', VET: 'VeChain', JASMY: 'JasmyCoin',
  EIGEN: 'EigenLayer', ETHFI: 'ether.fi', MORPHO: 'Morpho', AERO: 'Aerodrome', BERA: 'Berachain',
  S: 'Sonic', W: 'Wormhole', ALT: 'AltLayer', SAGA: 'Saga', CFX: 'Conflux', ATH: 'Aethir',
  BEAM: 'Beam', ZORA: 'Zora', PUMP: 'Pump.fun', ASTER: 'Aster', AVNT: 'Avantis', SPK: 'Spark',
  RESOLV: 'Resolv', TOWNS: 'Towns', LIT: 'Lighter', MERL: 'Merlin', GRAM: 'Gram', NIGHT: 'Midnight',
  STETH: 'Lido Staked ETH', PAXG: 'PAX Gold', EURC: 'Euro Coin', COIN50: 'COIN50 Index',
  // equities and funds
  AAPL: 'Apple', AMZN: 'Amazon', AMD: 'AMD', GOOGL: 'Alphabet', META: 'Meta', MSFT: 'Microsoft',
  NVDA: 'Nvidia', TSLA: 'Tesla', TSM: 'TSMC', INTC: 'Intel', MU: 'Micron', MRVL: 'Marvell',
  AVGO: 'Broadcom', ORCL: 'Oracle', QCOM: 'Qualcomm', ARM: 'Arm', DELL: 'Dell', NET: 'Cloudflare',
  PANW: 'Palo Alto Networks', CRWD: 'CrowdStrike', PLTR: 'Palantir', COHR: 'Coherent', WDC: 'Western Digital',
  SNDK: 'Sandisk', MSTR: 'Strategy', HOOD: 'Robinhood', CRCL: 'Circle', BMNR: 'BitMine', IREN: 'IREN',
  CRWV: 'CoreWeave', NBIS: 'Nebius', RKLB: 'Rocket Lab', AAOI: 'Applied Optoelectronics', AXTI: 'AXT',
  LITE: 'Lumentum', BE: 'Bloom Energy', SPY: 'S&P 500 ETF', QQQ: 'Nasdaq 100 ETF', TQQQ: 'Nasdaq 3× Bull',
  SQQQ: 'Nasdaq 3× Bear', SOXL: 'Semis 3× Bull', SOXS: 'Semis 3× Bear', EWY: 'South Korea ETF',
  // commodities
  GOLD: 'Gold', SILVER: 'Silver', WTIOIL: 'WTI Crude Oil', BRENTOIL: 'Brent Crude Oil', NATGAS: 'Natural Gas',
  // private companies
  OPENAI: 'OpenAI', SPCX: 'SpaceX', ANT: 'Anthropic',
};

// Fallback grouping when the exchange does not say what an instrument tracks.
const STOCKS = new Set([
  'AAPL', 'AMZN', 'AMD', 'GOOGL', 'META', 'MSFT', 'NVDA', 'TSLA', 'TSM', 'INTC', 'MU', 'MRVL', 'AVGO', 'ORCL',
  'QCOM', 'ARM', 'DELL', 'NET', 'PANW', 'CRWD', 'PLTR', 'COHR', 'WDC', 'SNDK', 'MSTR', 'HOOD', 'CRCL', 'BMNR',
  'IREN', 'CRWV', 'NBIS', 'RKLB', 'AAOI', 'AXTI', 'LITE', 'BE', 'SPY', 'QQQ', 'TQQQ', 'SQQQ', 'SOXL', 'SOXS',
  'EWY', 'CBRS', 'DRAM', 'KORU', 'SKHY', 'SNXX',
]);
const COMMODITIES = new Set(['GOLD', 'SILVER', 'WTIOIL', 'BRENTOIL', 'NATGAS']);
const PRIVATE = new Set(['OPENAI', 'SPCX', 'ANT']);

export const CATEGORIES = [
  { id: 'all', label: 'All' },
  { id: 'fav', label: 'Watchlist' },
  { id: 'crypto', label: 'Crypto' },
  { id: 'stocks', label: 'Stocks' },
  { id: 'commodities', label: 'Commodities' },
  { id: 'private', label: 'Pre-IPO' },
];

export function categoryOf(instrument) {
  const base = instrument.base_currency;
  if (PRIVATE.has(base)) return 'private';
  if (COMMODITIES.has(base)) return 'commodities';
  if (STOCKS.has(base)) return 'stocks';
  const u = String(instrument.underlying_type || '').toLowerCase();
  if (u.startsWith('crypto')) return 'crypto'; // includes crypto indices such as COIN50
  if (u.includes('commod')) return 'commodities';
  if (u.includes('equit') || u.includes('stock') || u.includes('etf') || u.includes('index')) return 'stocks';
  if (u.includes('private') || u.includes('ipo')) return 'private';
  if (u && u !== 'crypto') return 'stocks';
  return 'crypto';
}

export function nameOf(base) {
  return NAMES[base] || base;
}

/** "BTC_USDC-PERPETUAL" -> "BTC". */
export function baseOf(instrumentName) {
  return String(instrumentName).split('_')[0];
}

export function instrumentNameOf(base) {
  return base + '_USDC-PERPETUAL';
}

function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Two hues for a market's monogram badge, stable for a given symbol. */
export function badgeOf(base) {
  const h = hash(base);
  const hue = h % 360;
  const hue2 = (hue + 40 + ((h >>> 9) % 50)) % 360;
  const letters = base.replace(/^1000/, '').slice(0, base.length > 4 ? 3 : 4);
  return {
    from: `hsl(${hue} 78% 62%)`,
    to: `hsl(${hue2} 82% 46%)`,
    angle: 120 + ((h >>> 4) % 90),
    text: letters.length > 3 ? letters.slice(0, 3) : letters,
  };
}
