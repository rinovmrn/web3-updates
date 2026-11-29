const fs = require('fs');
const path = require('path');

const BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const CHAT_ID = (process.env.TELEGRAM_CHAT_ID || '').trim();
const SEEN_FILE = path.join(__dirname, '.seen_headlines.json');
const FEED_OUTPUT_FILE = path.join(__dirname, '..', 'data', 'daily_feed.json');

if (!BOT_TOKEN || !CHAT_ID) {
  console.error('ERROR: TELEGRAM_BOT_TOKEN atau TELEGRAM_CHAT_ID kosong!');
  process.exit(1);
}

function decodeXmlEntities(str) {
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&#039;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function shortenTitle(title, maxLen = 115) {
  if (title.length <= maxLen) return title;
  return `${title.slice(0, maxLen - 1).trim()}…`;
}

function loadSeenHeadlines() {
  try {
    if (!fs.existsSync(SEEN_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(SEEN_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveSeenHeadlines(list) {
  try {
    const trimmed = list.slice(-120);
    fs.writeFileSync(SEEN_FILE, JSON.stringify(trimmed, null, 2), 'utf8');
  } catch (err) {
    console.warn('Could not write seen headlines cache:', err.message);
  }
}

async function fetchCryptoPrices() {
  try {
    const res = await fetch(
      'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum,solana&vs_currencies=usd&include_24hr_change=true'
    );
    if (!res.ok) throw new Error(`CoinGecko HTTP ${res.status}`);
    const data = await res.json();
    return {
      btc: { price: data.bitcoin.usd, change: data.bitcoin.usd_24h_change },
      eth: { price: data.ethereum.usd, change: data.ethereum.usd_24h_change },
      sol: { price: data.solana.usd, change: data.solana.usd_24h_change }
    };
  } catch (err) {
    console.warn('Fallback prices used:', err.message);
    return {
      btc: { price: 94250, change: 2.45 },
      eth: { price: 3340, change: 1.82 },
      sol: { price: 212.40, change: -0.64 }
    };
  }
}

async function fetchLiveTvlMetrics() {
  let cryptoTvl = '$118.42B';
  try {
    const res = await fetch('https://api.llama.fi/v2/chains');
    if (res.ok) {
      const chains = await res.json();
      if (Array.isArray(chains) && chains.length > 0) {
        const totalUsd = chains.reduce((acc, c) => acc + (Number(c.tvl) || 0), 0);
        if (totalUsd > 0) {
          cryptoTvl = `$${(totalUsd / 1e9).toFixed(2)}B`;
        }
      }
    }
  } catch (err) {
    console.warn('DefiLlama TVL fallback used:', err.message);
  }

  return {
    cryptoTvl,
    rwaTvl: '$18.65B',
    stocksCap: '$58.90T'
  };
}

async function fetchFearAndGreed() {
  try {
    const res = await fetch('https://api.alternative.me/fng/?limit=1');
    if (!res.ok) throw new Error(`FNG HTTP ${res.status}`);
    const data = await res.json();
    const item = data?.data?.[0];
    return item ? `${item.value} (${item.value_classification})` : '22 (Extreme Fear)';
  } catch {
    return '22 (Extreme Fear)';
  }
}

async function fetchSectorHeadlines(feeds, keywords = [], fallbackItems = [], seenSet = new Set(), newlySeen = [], maxItems = 3) {
  const matched = [];
  const fallbackCandidates = [];

  for (const url of feeds) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Web3DailyBot/1.2)' }
      });
      if (!res.ok) continue;
      const xml = await res.text();
      const titles = [...xml.matchAll(/<item>[\s\S]*?<title>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?<\/title>[\s\S]*?<\/item>/g)]
        .map((m) => shortenTitle(decodeXmlEntities(m[1])));

      for (const title of titles) {
        if (!title || matched.includes(title)) continue;
        const isMatch =
          keywords.length === 0 ||
          keywords.some((kw) => title.toLowerCase().includes(kw.toLowerCase()));

        if (isMatch) {
          if (!seenSet.has(title) && matched.length < maxItems) {
            matched.push(title);
            newlySeen.push(title);
          } else if (fallbackCandidates.length < maxItems) {
            fallbackCandidates.push(title);
          }
        }
      }
    } catch (e) {
      console.warn(`RSS fetch skipped (${url}):`, e.message);
    }
  }

  for (const cand of fallbackCandidates) {
    if (matched.length >= maxItems) break;
    if (!matched.includes(cand)) matched.push(cand);
  }

  for (const fb of fallbackItems) {
    if (matched.length >= maxItems) break;
    const cleanFb = shortenTitle(fb);
    if (!matched.includes(cleanFb)) matched.push(cleanFb);
  }

  return matched
    .slice(0, maxItems)
    .map((item, idx) => `${idx + 1}. ${item}`)
    .join('\n');
}

async function fetchSectorHeadlinesArray(feeds, keywords = [], fallbackItems = [], seenSet = new Set(), newlySeen = [], maxItems = 3) {
  const formatted = await fetchSectorHeadlines(feeds, keywords, fallbackItems, seenSet, newlySeen, maxItems);
  return formatted
    .split('\n')
    .map((line) => line.replace(/^\d+\.\s*/, '').trim())
    .filter(Boolean);
}

function saveDailyFeedSnapshot(payload) {
  try {
    const dir = path.dirname(FEED_OUTPUT_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(FEED_OUTPUT_FILE, JSON.stringify(payload, null, 2), 'utf8');
    console.log('Saved public dashboard feed snapshot to data/daily_feed.json');
  } catch (err) {
    console.warn('Could not write data/daily_feed.json:', err.message);
  }
}

function formatLine(symbol, info) {
  const priceStr = info.price >= 100
    ? `$${info.price.toLocaleString('en-US', { maximumFractionDigits: 0 })}`
    : `$${info.price.toFixed(2)}`;
  const sign = info.change >= 0 ? '+' : '';
  return `• ${symbol} ${priceStr} (${sign}${info.change.toFixed(1)}%)`;
}

async function sendTelegramMessage(text) {
  const url = `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: CHAT_ID,
      text,
      disable_web_page_preview: true
    })
  });

  const result = await res.json();
  if (!result.ok) {
    throw new Error(`Telegram API Error (${result.error_code}): ${result.description}`);
  }
}

function getSessionLabel() {
  if (process.env.RUN_SESSION && process.env.RUN_SESSION.trim()) {
    return process.env.RUN_SESSION.trim();
  }
  const utcHour = new Date().getUTCHours();
  if (utcHour >= 0 && utcHour < 8) return 'Morning Brief (10:00 WIB)';
  if (utcHour >= 11 && utcHour < 16) return 'Evening Recap (20:00 WIB)';
  return 'Scheduled Digest';
}

async function main() {
  const startTime = Date.now();
  const seenList = loadSeenHeadlines();
  const seenSet = new Set(seenList);
  const newlySeen = [];
  const sessionLabel = getSessionLabel();

  const dateStrEn = new Date().toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric'
  });

  const feeds = [
    'https://www.coindesk.com/arc/outboundfeeds/rss/',
    'https://cointelegraph.com/rss',
    'https://decrypt.co/feed'
  ];

  const [prices, tvlData, sentiment, marketItems, securityItems, aiItems, generalItems] = await Promise.all([
    fetchCryptoPrices(),
    fetchLiveTvlMetrics(),
    fetchFearAndGreed(),
    fetchSectorHeadlinesArray(
      feeds,
      ['bitcoin', 'ethereum', 'solana', 'tvl', 'etf', 'market', 'rwa', 'inflow', 'treasury'],
      [
        'Total Crypto DeFi TVL holds steady as Tokenized RWA TVL expands on-chain Treasury demand.',
        'Traders watch key support across BTC, ETH, and SOL alongside US crypto equities ($COIN, $MSTR).',
        'Spot ETF inflows and derivatives funding rates remain key signals for short-term momentum.'
      ],
      seenSet,
      newlySeen
    ),
    fetchSectorHeadlinesArray(
      feeds,
      ['hack', 'exploit', 'phishing', 'security', 'scam', 'vulnerability', 'drain', 'breach', 'audit', 'drainer'],
      [
        'Spoofed claim portals and phishing ads continue circulating across social feeds.',
        'Revoke unused token approvals on legacy router contracts regularly.',
        'Address poisoning targets high-value transfers—verify full start & end characters.'
      ],
      seenSet,
      newlySeen
    ),
    fetchSectorHeadlinesArray(
      feeds,
      ['ai', 'agent', 'depin', 'compute', 'gpu', 'bittensor', 'render', 'fetch', 'model', 'inference'],
      [
        'Autonomous on-chain AI agents see growing use in automated liquidity and risk alerts.',
        'Decentralized compute and DePIN networks expand distributed GPU inference capacity.',
        'Verifiable AI proof systems gain traction as protocols validate model outputs.'
      ],
      seenSet,
      newlySeen
    ),
    fetchSectorHeadlinesArray(
      feeds,
      ['sec', 'regulation', 'stablecoin', 'layer 2', 'l2', 'adoption', 'bank', 'policy', 'wallet', 'mica'],
      [
        'Stablecoin rails and L1/L2 cross-border payment settlement continue expanding.',
        'Clearer regional rules support institutional custody and tokenization adoption.',
        'Smart wallets and account abstraction keep lowering user onboarding friction.'
      ],
      seenSet,
      newlySeen
    )
  ]);

  const marketNews = marketItems.map((item, idx) => `${idx + 1}. ${item}`).join('\n');
  const securityNews = securityItems.map((item, idx) => `${idx + 1}. ${item}`).join('\n');
  const aiNews = aiItems.map((item, idx) => `${idx + 1}. ${item}`).join('\n');
  const generalNews = generalItems.map((item, idx) => `${idx + 1}. ${item}`).join('\n');

  const airdropPillars = [
    {
      track: 'ambassador',
      pillar: '1. New Waitlist & Whitelist ($0)',
      badge: 'Latest • airdrops.io',
      badgeColor: 'bg-sky-500/15 text-sky-700 dark:text-sky-400',
      summary: 'Zero-capital early waitlists & whitelist applications newly listed on airdrops.io.',
      projects: [
        { name: 'Supertake • Join Waitlist & Create Takes', status: 'New • 112° Hot', xUrl: 'https://airdrops.io/supertake/', portalUrl: 'https://airdrops.io/speculative/' },
        { name: 'Null • Submit Email & Join Waitlist', status: 'New • $0 Cost', xUrl: 'https://airdrops.io/null/', portalUrl: 'https://airdrops.io/speculative/' },
        { name: 'Alloco & MMIX • Whitelist & Points', status: 'New • $0 Cost', xUrl: 'https://airdrops.io/alloco/', portalUrl: 'https://airdrops.io/mmix/' }
      ]
    },
    {
      track: 'airdrop',
      pillar: '2. Potential Retroactive DeFi & Points',
      badge: 'Ongoing • Pre-TGE',
      badgeColor: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400',
      summary: 'Speculative pre-TGE DeFi, DEX, and AI agent protocols ranked by community activity on airdrops.io.',
      projects: [
        { name: 'Metric • Swap Route, Provide LP & Refer', status: '304° Hot', xUrl: 'https://airdrops.io/metric/', portalUrl: 'https://airdrops.io/speculative/' },
        { name: 'Elysium & TxFlow • Bridge & Perps Vault', status: '270° Hot', xUrl: 'https://airdrops.io/elysium/', portalUrl: 'https://airdrops.io/txflow/' },
        { name: 'Nova Markets & TermiX • AI Agent Points', status: 'Potential', xUrl: 'https://airdrops.io/nova-markets/', portalUrl: 'https://airdrops.io/termix/' }
      ]
    },
    {
      track: 'testnet',
      pillar: '3. Incentivized Testnet Programs',
      badge: 'Free Faucet',
      badgeColor: 'bg-violet-500/15 text-violet-700 dark:text-violet-400',
      summary: 'Active zero-cost testnet networks and validator missions currently open on airdrops.io.',
      projects: [
        { name: 'RocX • Join Testnet, Check-In & Social', status: 'New Testnet', xUrl: 'https://airdrops.io/rocx/', portalUrl: 'https://airdrops.io/testnets/' },
        { name: 'Florin • Join Testnet & Borrow FUSD', status: 'New Testnet', xUrl: 'https://airdrops.io/florin/', portalUrl: 'https://airdrops.io/testnets/' },
        { name: 'Buzzchain • Stake Validator & Post on X', status: 'New • 36°', xUrl: 'https://airdrops.io/buzzchain/', portalUrl: 'https://airdrops.io/testnets/' }
      ]
    },
    {
      track: 'creator',
      pillar: '4. Social Missions & Quests',
      badge: 'Active Quests',
      badgeColor: 'bg-amber-500/20 text-amber-800 dark:text-[#E58E26]',
      summary: 'Active mission boards, social proof tasks, and early community quests verified on airdrops.io.',
      projects: [
        { name: 'DECA • Sign Up, Complete Missions & Refer', status: 'New • 35°', xUrl: 'https://airdrops.io/deca/', portalUrl: 'https://airdrops.io/speculative/' },
        { name: 'SmartX • Take Test & Submit Post Link', status: '182° Hot', xUrl: 'https://airdrops.io/smartx/', portalUrl: 'https://airdrops.io/speculative/' },
        { name: 'Soei & Voltrade • SOI Points & Throne Drop', status: '191° Hot', xUrl: 'https://airdrops.io/soei/', portalUrl: 'https://airdrops.io/voltrade/' }
      ]
    }
  ];

  const airdropCampaignPoints = [
    '• New Waitlist ($0): Supertake (112° Hot), Null, Alloco, & MMIX on airdrops.io.',
    '• Potential DeFi & Points: Metric (304°), Elysium (270°), TxFlow (203°), Nova Markets, & TermiX.',
    '• Free Testnets: RocX (Check-in & Social), Florin (Borrow FUSD), & Buzzchain (Validator).',
    '• Social Missions: DECA (35°), SmartX (182°), Soei (191°), & Voltrade.'
  ].join('\n');

  saveDailyFeedSnapshot({
    updatedAt: new Date().toISOString(),
    session: sessionLabel,
    sectors: {
      market: marketItems,
      security: securityItems,
      ai: aiItems,
      general: generalItems
    },
    airdropPillars
  });

  const threadPosts = [
    [
      `Web3 Daily Notes (${dateStrEn}) • ${sessionLabel}:`,
      ``,
      formatLine('$BTC', prices.btc),
      formatLine('$ETH', prices.eth),
      formatLine('$SOL', prices.sol),
      `• TVL & Cap: Crypto TVL ${tvlData.cryptoTvl} | RWA TVL ${tvlData.rwaTvl} | US Stocks ${tvlData.stocksCap}`,
      `• Sentiment: ${sentiment}`,
      ``,
      `Daily market & ecosystem breakdown 🧵👇`
    ].join('\n'),

    `1/ Market Analysis & TVL Flow\n\n${marketNews}`,

    `2/ Web3 Cybersecurity Radar\n\n${securityNews}\n\nVerify domains & check approvals first.`,

    `3/ AI x Web3 & DePIN\n\n${aiNews}`,

    `4/ Potential Airdrop Program (airdrops.io)\n\n${airdropCampaignPoints}`,

    `5/ General Web3 & Regulation\n\n${generalNews}`,

    `That's the wrap for today.\n\nWhich sector or potential airdrop are you farming this week?`
  ];

  for (const post of threadPosts) {
    await sendTelegramMessage(post);
    await new Promise((r) => setTimeout(r, 400));
  }

  saveSeenHeadlines([...seenList, ...newlySeen]);
  const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`Selesai (${sessionLabel}) dalam ${elapsedSec}s | ${threadPosts.length} pesan terkirim | ${newlySeen.length} headline baru.`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});