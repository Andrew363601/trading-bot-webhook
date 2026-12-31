// HARD PUSH:

import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useSwipeable } from 'react-swipeable';
import { useSupabaseClient, useSession } from '@supabase/auth-helpers-react';
import Link from 'next/link'; 
import { createChart, CrosshairMode, CandlestickSeries, createSeriesMarkers, HistogramSeries } from 'lightweight-charts';
import { 
  Database, BarChart3, Cpu, Terminal as TerminalIcon, 
  Send, Activity, PieChart, Shield, Zap, TrendingUp, TrendingDown,
  Target, AlertTriangle, ArrowRight, RefreshCw, Layers, BrainCircuit,
  Settings, LogOut, Clock, Crosshair, ChevronRight, Menu, X, PlusCircle,
  Search, AlertOctagon, Eye, Minimize2, Maximize2, Power, ChevronDown, ChevronUp, Sun, Moon,
  Minus, Slash, Type, Eraser, Sliders, FlaskConical, Lock, Code
} from 'lucide-react';
import { hasStudioAccess } from '../lib/entitlements.js';
import AuthGuard from '../components/AuthGuard';
import MarketScanner from '../components/MarketScanner';
import StrategyGroupsPanel from '../components/StrategyGroupsPanel';
import QuickStartGuide from '../components/QuickStartGuide';
// 🟢 AM74 — shared legal-terms modal (auth.js + index.js render the same text).
import LegalTermsModal from '../components/LegalTermsModal';
// 🟢 AM74 — activation CTA: deploy the first PAPER strategy via the canonical path.
import DeployFirstStrategyCard from '../components/DeployFirstStrategyCard';
// 🟢 AM74 — the tour order lives ONLY in quick-start-config; callbacks resolve ids.
import { QUICK_START_STEPS } from '../lib/quick-start-config';
// 🟢 AM74 — onboarding-progress engine (pure) + nudge rules.
import { computeOnboardingState, nextOnboardingStep, evaluateNudge } from '../lib/onboarding-state';
import ChartToolbar from '../components/ChartToolbar';
import CoinglassPanes from '../components/CoinglassPanes';
import CoinglassOverlayLines from '../components/CoinglassOverlayLines';
import CoinglassHeatmap from '../components/CoinglassHeatmap';
import ChartDrawingLayer from '../components/ChartDrawingLayer';
import ChatNotification from '../components/ChatNotification';
import WebhookResultCard from '../components/WebhookResultCard';
import { getCoinbaseAffiliateLink } from '../lib/constants';
import { trackEvent } from '../lib/analytics';
// 🟢 AM70 — venue identity (shared with the scanner) + spot × margin facts for the
// strategy card's venue badge, granular strip, and Borrowing chips.
import { VENUE_META, venueFromAssetId } from '../lib/venue-meta.js';
import {
  BORROWING_LABEL, CASH_CHIP_LABEL, INTEREST_DISCLOSURE, SPOT_MARGIN_EUR_ERROR,
  borrowingChipClass, deriveBorrowingLevels, isMarginEligible, maxBorrowingLevel,
} from '../lib/spot-margin-facts.js';
// 🟢 AM72 — canonical parameters schema: the edit modal never renders a legacy key
// (execution_mode/market_type/…) and the save strips them from the blob.
import { sanitizeParameters, LEGACY_PARAM_KEYS } from '../lib/strategy-params.js';
// 🟢 AM72 — per-venue taker fee (bps/side) for the contract-spec strip.
import { takerFeeLabel } from '../lib/venue-fees.js';
// 🟢 AM73 — order-readiness: the cash/margin mode badge + readiness rows.
import { deriveOrderMode } from '../lib/order-readiness.js';

export default function Dashboard() {
  return (
    <AuthGuard>
      <DashboardContent />
    </AuthGuard>
  );
}

function DashboardContent() {
  const supabase = useSupabaseClient();
  const session = useSession();
  // Phase 3.4 test UX: local toggle to demonstrate prompts in UI without affecting production flow
  const [phase3Test, setPhase3Test] = useState(false);
  // Phase 3.4 UX prompts state
  const [phase3Pending, setPhase3Pending] = useState(null); // { mode: 'PAPER'|'LIVE', source: 'chat'|'ui', message?: string }
  const [theme, setTheme] = useState('dark'); // Default to dark mode

  // Theme persistence
  useEffect(() => {
    const savedTheme = localStorage.getItem('theme');
    if (savedTheme) {
      setTheme(savedTheme);
      document.documentElement.classList.toggle('dark', savedTheme === 'dark');
    } else {
      document.documentElement.classList.add('dark'); // Default to dark if no preference
    }
  }, []);

  useEffect(() => {
    localStorage.setItem('theme', theme);
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  // 🟢 AM74 — DESKTOP LAYOUT LOCKS. On desktop the matrix defaults OPEN and the
  // chat panel defaults EXPANDED; both persist per-user in localStorage. Mobile
  // keeps its existing collapsed/drawer behavior. Runs once on mount and is
  // SSR-safe: the state starts false, so the server and the first client render
  // agree, then this effect applies the persisted/desktop default.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const isDesktop = window.innerWidth >= 1024;
    const savedScanner = localStorage.getItem('nexus_scanner_open');
    setShowScanner(savedScanner !== null ? savedScanner === 'true' : isDesktop);
    const savedChat = localStorage.getItem('nexus_chat_minimized');
    setChatMinimized(savedChat !== null ? savedChat === 'true' : !isDesktop);
    // 🟢 AM74 — the ask-once tour prompt is remembered per user.
    setTourPromptAnswered(localStorage.getItem('nexus_tour_prompt_answered') === 'true');
  }, []);

  // 🟢 AM74 — answer the ask-once tour prompt. Yes mounts the Quick Start guide;
  // No (or Yes) is remembered so the prompt never nags again.
  const answerTourPrompt = useCallback((yes) => {
    setTourPromptAnswered(true);
    try { localStorage.setItem('nexus_tour_prompt_answered', 'true'); } catch { /* non-fatal */ }
    if (yes) {
      setQuickStartDismissed(false);
      quickStartRef.current?.show?.();
    }
  }, []);

  // 🟢 AM74 — persist the layout prefs on EXPLICIT user toggles only. The
  // QuickStart tour's transient opens must not clobber the user's preference.
  const persistScannerOpen = useCallback((open) => {
    setShowScanner(open);
    try { localStorage.setItem('nexus_scanner_open', String(open)); } catch { /* non-fatal */ }
  }, []);
  const persistChatMinimized = useCallback((min) => {
    setChatMinimized(min);
    try { localStorage.setItem('nexus_chat_minimized', String(min)); } catch { /* non-fatal */ }
  }, []);

  const toggleTheme = () => {
    setTheme(prevTheme => (prevTheme === 'dark' ? 'light' : 'dark'));
  };

  // Helper to normalize asset symbols for consistent comparison
  const normalizeAssetSymbol = useCallback((symbol) => {
    if (!symbol) return '';
    let base = String(symbol).toUpperCase().trim();
    base = base.replace(/(-PERP-INTX|-PERP|-INTX|-CDE|-USDT|-USDC|-USD)/g, '');
    base = base.split('-')[0];
    return base;
  }, []);

  const [activeAsset, setActiveAsset] = useState('BTC-PERP-INTX');
  const [activeTab, setActiveTab] = useState('ANALYTICS');
  // 🟢 PUSH AM11 — Shadow Trades inline tab (fed from /api/shadow-trades)
  const [shadowTrades, setShadowTrades] = useState([]);
  
  const [assetsList, setAssetsList] = useState([
    'BTC-PERP-INTX', 'ETH-PERP-INTX', 'SOL-PERP-INTX', 'DOGE-PERP-INTX',
    'LINK-PERP-INTX', 'AVAX-PERP-INTX', 'LTC-PERP-INTX', 'BCH-PERP-INTX',
    'BCP-20DEC30-CDE'
  ]);
  
  const [livePrice, setLivePrice] = useState(0); 
  const [tradeLogs, setTradeLogs] = useState([]);
  const [debouncedTradeLogs, setDebouncedTradeLogs] = useState([]);

  // Debounce tradeLogs updates to stabilize chart markers
  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedTradeLogs(tradeLogs);
    }, 200); // Debounce for 200ms
    return () => {
      clearTimeout(handler);
    };
  }, [tradeLogs]);
  const [activeStrategies, setActiveStrategies] = useState([]);
  const [scanStream, setScanStream] = useState([]); 
  const [portfolio, setPortfolio] = useState({ live: { balance: 0 }, paper: { balance: 5000, initial: 5000 } });
  const [loading, setLoading] = useState(true);
  const [tenantId, setTenantId] = useState(null); // Cache tenant_id for data filtering
  const [billingTier, setBillingTier] = useState('FREE_TRIAL'); // Track user tier for banners
  const [billingStatus, setBillingStatus] = useState(null); // { active: bool, reason: str, pausedCount: num, tier: str }
  const [portalLoading, setPortalLoading] = useState(false);
  
  // Header metrics state for reactive updates
  const [latestScan, setLatestScan] = useState(null);
  const [bids, setBids] = useState(0);
  const [asks, setAsks] = useState(0);
  const [cvd, setCvd] = useState(0);
  const [totalLiquidity, setTotalLiquidity] = useState(0);
  const [targetPercent, setTargetPercent] = useState(50);
  
  const [livePositions, setLivePositions] = useState([]);
  const [liveOrders, setLiveOrders] = useState([]);
  const [isChartMaximized, setIsChartMaximized] = useState(false);
  // "Pull-down" expand for the chart — gives the user a larger drawing/analysis
  // surface without going fullscreen. Persists across asset switches.
  const [isChartExpanded, setIsChartExpanded] = useState(false);
  // Active drawing tool on the chart:
  //   null | 'hline' | 'vline' | 'tline' | 'ray' | 'rect' | 'fib' | 'brush' | 'text' | 'eraser'
  // All drawings are time/price anchored (see ChartDrawingLayer) so they stay
  // glued to the grid when the user pans / zooms.
  const [drawingTool, setDrawingTool] = useState(null);
  const [drawColor, setDrawColor] = useState('#6366f1'); // indigo default
  const [drawings, setDrawings] = useState([]); // [{ id, type, points:[{time,price}], color, text? }]
  const [drawingsVersion, setDrawingsVersion] = useState(0); // bump to redraw on live ticks
  // Coinglass indicator overlays — { id, kind: 'overlay'|'pane', label } objects.
  // overlay = drawn on top of the candle series (e.g. liquidation heatmap).
  // pane    = stacked below the chart (e.g. funding rate, OI). Pane indicators
  // are hidden on mobile when the chart is collapsed; overlays always show.
  const [selectedCoinglassIndicators, setSelectedCoinglassIndicators] = useState([]);
  const [showIndicatorMenu, setShowIndicatorMenu] = useState(false);
  const [isDefconActive, setIsDefconActive] = useState(false);
  // 🟢 AM74 — desktop layout lock: the matrix defaults OPEN on desktop (persisted
  // per-user in localStorage). Initialized false to avoid an SSR hydration
  // mismatch; the mount effect above applies the persisted/desktop default.
  const [showScanner, setShowScanner] = useState(false);
  // 🟢 AM74 — chat panel minimize/expand (desktop layout lock). Persisted per-user.
  const [chatMinimized, setChatMinimized] = useState(false);
  // 🟢 AM70 — LIFTED scanner context (venue + selection) so closing/reopening the
  // matrix restores the exact venue + asset ("go back all over again" dies here).
  const [scannerVenue, setScannerVenue] = useState('coinbase');
  const [scannerAssetId, setScannerAssetId] = useState(null);
  // 🟢 AM70 — card-level toast for Borrowing-chip deploys (AM64 pattern).
  const [cardToast, setCardToast] = useState(null);
  // 🟢 AM70 — venue-native facts for the ACTIVE asset (drives the card's granular
  // strip + Borrowing chips). Honest-absent: null when the venue has no row.
  const [activeAssetFacts, setActiveAssetFacts] = useState(null);
  // 🟢 AM73 — ORDER-READINESS rows for the active krakenspot asset (from the
  // extended /api/kraken-spot-test probe). null = not fetched / not applicable.
  const [activeReadiness, setActiveReadiness] = useState(null);
  const [showMobileMenu, setShowMobileMenu] = useState(false);

  // Profile settings state
  const [showProfileModal, setShowProfileModal] = useState(false);
  const [profileFullName, setProfileFullName] = useState('');
  const [profileApiKey, setProfileApiKey] = useState('');
  const [profileApiSecret, setProfileApiSecret] = useState('');
  const [profileWebhookUrl, setProfileWebhookUrl] = useState('');
  const [profileNexusWebhookUrl, setProfileNexusWebhookUrl] = useState('');
  const [profileLeaderboardOptIn, setProfileLeaderboardOptIn] = useState(true);
  const [profileShareMemory, setProfileShareMemory] = useState(true);
  const [profileAlias, setProfileAlias] = useState('');
  const [profileSaving, setProfileSaving] = useState(false);
  const [profileMessage, setProfileMessage] = useState('');

  // Risk profile preview state (for profile modal)
  const [riskPreview, setRiskPreview] = useState(null);

  // Legal compliance state
  const [termsAccepted, setTermsAccepted] = useState(true);
  const [showLegalModal, setShowLegalModal] = useState(false);
  const [selectedJurisdiction, setSelectedJurisdiction] = useState('');
  // 🟢 AM74 — in-flight flag for the shared legal modal's accept button.
  const [legalSaving, setLegalSaving] = useState(false);
  // 🟢 AM74 — risk answers for the activation CTA's PAPER sizing rule.
  const [onboardingRisk, setOnboardingRisk] = useState(null);
  // 🟢 AM74 — ask-once agent-guided-tour prompt. Default true (SSR-safe); the
  // mount effect reads the persisted answer.
  const [tourPromptAnswered, setTourPromptAnswered] = useState(true);
  // 🟢 AM74 — dismissible in-app nudge toast (rule-based, no LLM).
  const [nudgeDismissed, setNudgeDismissed] = useState(false);

  // Risk assessment & quick start state
  // NOTE: The legacy 4-step onboarding modal was removed. The 12-step Quick Start
  // coach-mark guide (QuickStartGuide / quick-start-config.js) is the single source
  // of onboarding truth, gated by tenant_settings.quick_start_dismissed.
  const [riskAssessmentComplete, setRiskAssessmentComplete] = useState(true); // default true, set after fetch
  const [quickStartDismissed, setQuickStartDismissed] = useState(true);
  const [onboardingMessageSent, setOnboardingMessageSent] = useState(false);
  const quickStartRef = useRef(null);

  // Trial grace period banner
  const [graceBanner, setGraceBanner] = useState(null); // { daysLeft: number } or null

  const chartContainerRef = useRef(null);
  const chartRef = useRef(null);
  const seriesRef = useRef(null);
  const volumeSeriesRef = useRef(null);
  const seriesMarkersRef = useRef(null); 
  const priceLinesRef = useRef([]);
  const volumeLinesRef = useRef([]);
  // 🟢 AM60 (ADD) — explicit empty-state flag for the main candle chart.
  const [noChartData, setNoChartData] = useState(false);
  const [chartTimeframe, setChartTimeframe] = useState('1m');
  const [showMarkers, setShowMarkers] = useState(true);
  const [showPriceLines, setShowPriceLines] = useState(true);
  // 🛡️ AH1 — shadow-portfolio chart markers. Independent toggle, default OFF.
  const [showShadow, setShowShadow] = useState(false);
  const [shadowPortfolio, setShadowPortfolio] = useState([]);
  // 🛡️ AK1 — LIVE shadow TP/SL price lines, tracked per shadow row id so they can
  // be removed when the row resolves (sim_exit_time appears) or the toggle goes off.
  const shadowLinesRef = useRef({});

  const isLoadingOlderRef = useRef(false);
  const allChartDataRef = useRef([]);
  const earliestFetchedTimeRef = useRef(null);
  // 🛠️ CLOSURE-SAFE refs for the chart's lazy-load subscription. The chart-init
  // useEffect runs once (empty deps) so any state read inside it would be frozen
  // at mount time — that's how the previous chart was fetching candles for the
  // ORIGINAL asset while the user was viewing a different one, then stitching
  // them in and "snapping" the price scale. These refs always reflect the
  // current selection so the in-flight stitcher uses the right asset/timeframe.
  const activeAssetRef = useRef(null);
  const chartTimeframeRef = useRef('1m');

  const [localInput, setLocalInput] = useState('');

  // Trade log filter state
  const [logStrategyFilter, setLogStrategyFilter] = useState('ALL');
  const [logStatusFilter, setLogStatusFilter] = useState('ALL');
  const [sessionLogAgentFilter, setSessionLogAgentFilter] = useState('ALL'); // New state for session log filter

  // Active matrix navigation state
  const [currentStrategyIndex, setCurrentStrategyIndex] = useState(0);
  const [strategyMetadata, setStrategyMetadata] = useState([]);
  const [sessionLogs, setSessionLogs] = useState([]);

  // Strategy management state for edit modal
  const [editingStrategy, setEditingStrategy] = useState(null);
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [editingParameters, setEditingParameters] = useState({});
  const [editingExecutionMode, setEditingExecutionMode] = useState('PAPER');

  const normalizeParametersForEditor = useCallback((params) => {
    if (!params) return {};

    // Reverse timeframe mapping: Coinbase API format → short display format
    const coinbaseToShort = {
      'ONE_MINUTE': '1m', 'FIVE_MINUTE': '5m', 'FIFTEEN_MINUTE': '15m',
      'THIRTY_MINUTE': '30m', 'ONE_HOUR': '1h', 'TWO_HOUR': '2h',
      'FOUR_HOUR': '4h', 'SIX_HOUR': '6h', 'ONE_DAY': '1d',
      '1HR': '1h', '5MIN': '5m', '15MIN': '15m', '30MIN': '30m'
    };

    // FIX 41: Dual-platform TF dropdowns (Coinglass STARTUP x Coinbase granularities).
    // macro_tf / trigger_tf ONLY — every value is a native Coinbase granularity, so
    // the ATR fetch path is always native (Fix 42 dropped). Offered values cover
    // Coinglass STARTUP plan intervals (>= 30m) plus real-time trigger TFs.
    const TF_SELECT_CONFIG = {
      trigger_tf: {
        groupLabel: 'Coinglass STARTUP intervals — Trigger',
        options: [
          { value: '5m', hint: 'real-time' },
          { value: '15m', hint: 'real-time' },
          { value: '30m', hint: '90d' },
          { value: '1h', hint: '180d' },
        ],
      },
      macro_tf: {
        groupLabel: 'Coinglass STARTUP intervals — Macro',
        options: [
          { value: '30m', hint: '90d' },
          { value: '1h', hint: '180d' },
          { value: '2h', hint: '180d' },
          { value: '6h', hint: '360d' },
          { value: '1d', hint: 'all-time' },
        ],
      },
    };

    const normalized = {};
    for (const key in params) {
      // 🟢 AM72 — never render a legacy/duplicate-truth key as an editable field.
      // execution_mode is the dropdown at the top of the modal (the column is truth);
      // market_type is derived from the venue; the *_pct/quantity keys are UI labels.
      if (LEGACY_PARAM_KEYS.includes(key)) continue;
      const value = params[key];
      // AM88: never render structured engine/router objects (router_candidates,
      // router_seed, regime_params) as text inputs — saving them corrupts arrays.
      if (value !== null && typeof value === 'object' && !(('default' in value) && ('type' in value))) continue;
      if (typeof value === 'object' && value !== null && 'default' in value && 'type' in value) {
        normalized[key] = value;
      } else if (TF_SELECT_CONFIG[key]) {
        // FIX 41: dual-platform TF dropdown — macro_tf / trigger_tf only.
        const cfg = TF_SELECT_CONFIG[key];
        let displayValue = value;
        if (coinbaseToShort[displayValue?.toUpperCase()]) {
          displayValue = coinbaseToShort[displayValue.toUpperCase()];
        }
        // Legacy stored value outside the offered set → keep visible but fall back
        // to first offered option for the select; the raw value is preserved in
        // legacyValue so save keeps it unchanged when untouched.
        const isOffered = cfg.options.some(o => o.value === displayValue);
        normalized[key] = {
          default: isOffered ? displayValue : cfg.options[0].value,
          legacyValue: isOffered ? undefined : displayValue,
          type: 'select',
          options: cfg.options,
          label: cfg.groupLabel,
        };
      } else {
        let displayValue = value;
        // Convert Coinbase timeframe format to short display format for other _tf keys
        if ((key === 'macro_tf' || key === 'trigger_tf') && coinbaseToShort[displayValue?.toUpperCase()]) {
          displayValue = coinbaseToShort[displayValue.toUpperCase()];
        }
        normalized[key] = {
          default: displayValue,
          type: typeof value === 'number' ? 'number' : 'text',
          label: key.replace(/_/g, ' ').toUpperCase(),
          // Push F: per-key numeric ranges for editor inputs.
          ...(key === 'veto_cooldown_minutes' && { min: 1, max: 1440, step: 1 }),
          ...(key.includes('leverage') && { min: 1, max: 10 }),
          ...(key.includes('quantity') && { min: 0.001, max: 100 }),
          ...(key.includes('stop_loss_pct') && { min: 0.1, max: 20 }),
          ...(key.includes('take_profit_pct') && { min: 0.1, max: 50 }),
        };
      }
    }
    // Push F: always expose veto_cooldown_minutes in the editor, even when the
    // stored params lack it (empty = clear override → TF-scaled default).
    if (!('veto_cooldown_minutes' in normalized)) {
      normalized.veto_cooldown_minutes = {
        default: '',
        type: 'number',
        label: 'VETO COOLDOWN (MIN)',
        min: 1, max: 1440, step: 1,
      };
    }
    return normalized;
  }, []);

  // Push F: effective veto cooldown = explicit override, else 3 × trigger TF
  // minutes clamped 5–720 (mirrors workers/sniper.js). Shown on the strategy card.
  const computeEffectiveVetoCooldown = useCallback((params) => {
    const tfMinutes = {
      ONE_MINUTE: 1, FIVE_MINUTE: 5, FIFTEEN_MINUTE: 15, THIRTY_MINUTE: 30,
      ONE_HOUR: 60, TWO_HOUR: 120, FOUR_HOUR: 240, SIX_HOUR: 360, ONE_DAY: 1440,
    };
    const override = params?.veto_cooldown_minutes;
    if (override !== undefined && override !== null && override !== '') {
      const n = parseInt(override, 10);
      if (!isNaN(n)) return n;
    }
    const triggerTf = params?.trigger_tf;
    const mins = tfMinutes[String(triggerTf || '').toUpperCase()] || 60;
    return Math.min(Math.max(3 * mins, 5), 720);
  }, []);

  const flattenParametersForSave = useCallback((params) => {
    if (!params) return {};

    // Timeframe mapping: short format → Coinbase API format
    const tfToCoinbase = {
      '1m': 'ONE_MINUTE', '5m': 'FIVE_MINUTE', '15m': 'FIFTEEN_MINUTE',
      '30m': 'THIRTY_MINUTE', '1h': 'ONE_HOUR', '2h': 'TWO_HOUR',
      '4h': 'FOUR_HOUR', '6h': 'SIX_HOUR', '1d': 'ONE_DAY',
      '1hr': 'ONE_HOUR', '5min': 'FIVE_MINUTE', '15min': 'FIFTEEN_MINUTE',
      '30min': 'THIRTY_MINUTE', '2hr': 'TWO_HOUR', '4hr': 'FOUR_HOUR',
      '6hr': 'SIX_HOUR'
    };

    const flattened = {};
    for (const key in params) {
      const value = params[key];
      if (typeof value === 'object' && value !== null && ('default' in value || 'value' in value)) {
        let rawValue = value.value !== undefined ? value.value : value.default;
        // FIX 41: legacy values outside the dual-platform dropdown set are
        // preserved unchanged (user never touched them in the editor).
        if (value.legacyValue !== undefined && value.legacyValue !== null && value.legacyValue !== '') {
          flattened[key] = value.legacyValue;
          continue;
        }
        // Convert short timeframe formats to Coinbase format for macro_tf and trigger_tf
        if ((key === 'macro_tf' || key === 'trigger_tf') && tfToCoinbase[rawValue?.toLowerCase()]) {
          rawValue = tfToCoinbase[rawValue.toLowerCase()];
        }
        flattened[key] = rawValue;
      } else {
        flattened[key] = value;
      }
    }
    return flattened;
  }, []);

  // FIX 41: write-path allowlist for TF params — prevents sniper-death configs
  // (sub-30m macro TFs / unsupported trigger TFs) from ever being written.
  // Mirrors pages/api/strategy-config-update.js; the dashboard editor saves
  // directly to Supabase, so the guard must also live client-side.
  const TF_ALLOWLIST = {
    macro_tf: ['THIRTY_MINUTE', 'ONE_HOUR', 'TWO_HOUR', 'SIX_HOUR', 'ONE_DAY'],
    trigger_tf: ['FIVE_MINUTE', 'FIFTEEN_MINUTE', 'THIRTY_MINUTE', 'ONE_HOUR'],
  };
  const validateTfParams = useCallback((flatParams, editorParams) => {
    const errors = [];
    for (const [key, allowed] of Object.entries(TF_ALLOWLIST)) {
      if (flatParams[key] === undefined) continue; // untouched keys pass through
      // FIX 41: legacy stored values outside the offered set are accepted
      // unchanged (the user never edited them in the editor).
      if (editorParams?.[key]?.legacyValue !== undefined) continue;
      if (!allowed.includes(String(flatParams[key]).toUpperCase())) {
        errors.push(`${key} must be one of: ${allowed.join(', ')}`);
      }
    }
    return errors;
  }, []);

  const [messages, setMessages] = useState([]);
  const [isLoading, setIsLoading] = useState(false);
  const [sdkError, setSdkError] = useState(null);
  const [onboardingWebhookResult, setOnboardingWebhookResult] = useState(null);

  // 🟢 AM74 — execute an agent-proposed UI action (onboarding tour). The agent
  // asks before each action (universal-confirmation rule untouched); this only
  // performs the mechanics through the existing QuickStartGuide machinery.
  const executeUiAction = useCallback((action) => {
    if (!action || typeof action !== 'object') return;
    try {
      if (action.action === 'open_matrix') {
        setShowScanner(true);
      } else if (action.action === 'jump_step' && action.stepId) {
        quickStartRef.current?.jumpToStep(action.stepId);
        quickStartRef.current?.show?.();
      } else if (action.action === 'highlight' && action.selector) {
        const el = document.querySelector(action.selector);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    } catch (e) {
      console.warn('[AM74] ui_action failed:', e.message);
    }
  }, []);

  const append = useCallback(async (message) => {
    if (isLoading) return;
    setIsLoading(true);
    setSdkError(null);
    
    const updatedMessages = [...messages, message];
    setMessages(updatedMessages);
    
    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          // 🟢 AM74 — opt into the NDJSON stream so the agent can emit ui_action
          // events (agent-guided tour). Legacy text clients are unaffected.
          'Accept': 'application/x-ndjson',
          'Authorization': session?.access_token ? `Bearer ${session.access_token}` : '',
        },
        body: JSON.stringify({ messages: updatedMessages }),
      });
      
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `Chat API returned ${res.status}`);
      }

      const isNdjson = String(res.headers.get('content-type') || '').includes('application/x-ndjson');
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let parsedContent = '';
      let buffer = '';

      const handleEvent = (evt) => {
        if (!evt || typeof evt !== 'object') return;
        if (evt.type === 'final') {
          parsedContent = evt.text || parsedContent;
        } else if (evt.type === 'ticker' || evt.type === 'note') {
          const line = evt.line || evt.text || '';
          if (line) parsedContent += (parsedContent ? '\n' : '') + line;
        } else if (evt.type === 'run' && evt.url) {
          parsedContent += (parsedContent ? '\n' : '') + evt.url;
        } else if (evt.type === 'ui_action') {
          executeUiAction(evt);
        } else if (evt.type === 'error') {
          setSdkError(evt.message || 'Chat error');
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        if (!isNdjson) {
          // Legacy plain-text stream — accumulate verbatim.
          parsedContent += chunk;
          continue;
        }
        buffer += chunk;
        const lines = buffer.split('\n');
        buffer = lines.pop(); // keep the trailing partial line
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try { handleEvent(JSON.parse(trimmed)); }
          catch { parsedContent += trimmed; } // non-JSON line → treat as text
        }
      }
      if (isNdjson && buffer.trim()) {
        try { handleEvent(JSON.parse(buffer.trim())); }
        catch { parsedContent += buffer.trim(); }
      }
      
      const assistantMessage = { 
        role: 'assistant', 
        content: parsedContent || 'No response generated', 
        id: Date.now().toString() 
      };
      
      // Only add non-empty responses to conversation history
      if (parsedContent && parsedContent !== 'No response generated') {
        setMessages(prev => [...prev, assistantMessage]);
      } else {
        console.warn("[CHAT DEBUG] Empty response received, not adding to conversation history.");
      }
    } catch (err) {
      console.error("[NEXUS AGENT FATAL]:", err);
      setSdkError(err.message);
    } finally {
      setIsLoading(false);
    }
  }, [messages, isLoading, session?.access_token, executeUiAction]);

  // Persist messages to session storage to avoid losing them on reload.
  // 🔒 SECURITY: Strip sensitive patterns (API keys, secrets) before persisting.
  useEffect(() => {
    if (messages.length > 0) {
      const sensitivePatterns = [
        /-----BEGIN/g,
        /organizations\//gi,
        /api[_ ]?key/i,
        /api[_ ]?secret/i,
        /private[_ ]?key/i
      ];
      const sanitizedMessages = messages.map(m => {
        if (!m.content || typeof m.content !== 'string') return m;
        let sanitized = m.content;
        for (const pattern of sensitivePatterns) {
          if (pattern.test(sanitized)) {
            sanitized = '[🔒 Sensitive credentials redacted for security]';
            break;
          }
        }
        return { ...m, content: sanitized };
      });
      sessionStorage.setItem('nexus_chat_history', JSON.stringify(sanitizedMessages));
    }
  }, [messages]);

  useEffect(() => {
    const saved = sessionStorage.getItem('nexus_chat_history');
    if (saved && messages.length === 0) {
      try {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          // Filter out any "No response generated" messages from history
          const cleanMessages = parsed.filter(m => 
            m.role !== 'assistant' || (m.content && m.content !== 'No response generated')
          );
          setMessages(cleanMessages);
        }
      } catch (e) {
        console.error("[NEXUS DEBUG] Failed to load chat history:", e);
      }
    }
  }, [setMessages, messages.length]);

  const chatEndRef = useRef(null);
  const trialActivatedTrackedRef = useRef(false);

  useEffect(() => {
    if (trialActivatedTrackedRef.current) return;

    const activationPending = sessionStorage.getItem('nexus_trial_activation_pending');
    if (activationPending === 'true') {
      sessionStorage.removeItem('nexus_trial_activation_pending');
      trialActivatedTrackedRef.current = true;
      trackEvent('trial_activated', { method: 'magic_link' });
      return;
    }

    const webhookPending = sessionStorage.getItem('webhook_pending');
    if (webhookPending) {
      sessionStorage.removeItem('webhook_pending');
      trialActivatedTrackedRef.current = true;
      trackEvent('trial_activated', { method: 'magic_link', source: 'chat_widget' });
    }
  }, []);

  useEffect(() => {
      const checkDefconTime = () => {
          const now = new Date();
          const formatter = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', hour12: false });
          const centralHour = parseInt(formatter.format(now), 10);
          setIsDefconActive(centralHour === 14); 
      };
      
      checkDefconTime();
      const defconInterval = setInterval(checkDefconTime, 60000); 
      return () => clearInterval(defconInterval);
  }, []);

  // Load tenant_id on mount for data filtering
  useEffect(() => {
    const loadTenantId = async () => {
      if (!session?.user?.id) return;
      try {
        const { data: users, error } = await supabase
          .from('tenant_users')
          .select('tenant_id, tenants(billing_tier)')
          .eq('auth_user_id', session.user.id)
          .single();

        if (error) {
          console.error('Failed to fetch tenant_id:', error);
          return;
        }
        if (users?.tenant_id) {
          setTenantId(users.tenant_id);
          if (users.tenants?.billing_tier) {
            setBillingTier(users.tenants.billing_tier);
          }

          if (!trialActivatedTrackedRef.current) {
            const activationPending = sessionStorage.getItem('nexus_trial_activation_pending');
            if (activationPending === 'true') {
              sessionStorage.removeItem('nexus_trial_activation_pending');
              trialActivatedTrackedRef.current = true;
              trackEvent('trial_activated', { method: 'magic_link' });
            }
          }

          console.log('[DEBUG] Loaded tenant_id for data filtering');

          // Fetch billing status
          try {
            const bRes = await fetch('/api/billing-status', {
              headers: {
                'Authorization': session?.access_token ? `Bearer ${session.access_token}` : ''
              }
            });
            if (bRes.ok) {
              const bData = await bRes.json();
              setBillingStatus(bData);
              if (bData.tier) setBillingTier(bData.tier);
            }
          } catch (err) {
            console.warn('[BILLING_STATUS] Failed to fetch billing status:', err.message);
          }

          // Fetch onboarding state
          try {
            const { data: settings } = await supabase
              .from('tenant_settings')
              .select('risk_assessment_complete, quick_start_dismissed, terms_accepted, jurisdiction, account_balance_usd, risk_per_trade_percent, max_position_size_usd, max_leverage')
              .eq('tenant_id', users.tenant_id)
              .single();

            if (settings) {
              setOnboardingRisk(settings);
              setRiskAssessmentComplete(settings.risk_assessment_complete !== false);
              setQuickStartDismissed(settings.quick_start_dismissed === true);
              setTermsAccepted(settings.terms_accepted === true);
              if (settings.jurisdiction) {
                setSelectedJurisdiction(settings.jurisdiction);
              }
              // 🟢 AM74 — SIGNUP-TERMS STAMP-ONCE. A user who ticked the signup
              // checkbox arrives with sessionStorage.nexus_terms_pending='true'
              // (set by auth.js). Stamp terms_accepted ONCE here and clear the
              // flag — no modal, no double-prompt. Accounts WITHOUT the flag
              // (older cohorts) keep the blocking modal fallback.
              const termsPending = sessionStorage.getItem('nexus_terms_pending') === 'true';
              if (termsPending && settings.terms_accepted !== true) {
                sessionStorage.removeItem('nexus_terms_pending');
                try {
                  await fetch('/api/configure-tenant-settings', {
                    method: 'POST',
                    headers: {
                      'Content-Type': 'application/json',
                      'Authorization': session?.access_token ? `Bearer ${session.access_token}` : ''
                    },
                    body: JSON.stringify({ terms_accepted: true })
                  });
                  setTermsAccepted(true);
                } catch (e) {
                  console.error('[AM74] Failed to stamp signup terms:', e);
                }
              } else if (settings.terms_accepted !== true) {
                setShowLegalModal(true);
              }
            }
          } catch (err) {
            console.error('[ONBOARDING] Failed to fetch settings:', err);
          }
        }
      } catch (err) {
        console.error('Failed to load tenant_id:', err);
      }
    };
    loadTenantId();
  }, [session?.user?.id, supabase]);

  // DETECT WEBHOOK ONBOARDING PARAMS (from magic link redirect)
  useEffect(() => {
    if (!session?.access_token || !tenantId) return;

    const params = new URLSearchParams(window.location.search);
    const webhookAsset = params.get('webhook_asset');
    const webhookStrategy = params.get('webhook_strategy');

    if (webhookAsset && webhookStrategy) {
      window.history.replaceState({}, document.title, window.location.pathname);

      const createWebhook = async () => {
        try {
          const res = await fetch('/api/create-webhook-strategy', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${session.access_token}`
            },
            body: JSON.stringify({
              asset: webhookAsset,
              strategy_name: webhookStrategy,
              execution_mode: 'PAPER'
            })
          });

          const data = await res.json();

          if (data.success) {
            setOnboardingWebhookResult({
              url: data.webhook_url,
              payload: data.tradingview_payload_template,
              strategy: data.strategy
            });

            setTimeout(() => {
              append({
                role: 'user',
                content: `I just set up a webhook strategy called "${webhookStrategy}" for ${webhookAsset} via the landing page. Give me the URL and TradingView JSON payload so I can copy them.`
              });
            }, 1500);
          }
        } catch (e) {
          console.error('[WEBHOOK ONBOARDING] Auto-create failed:', e);
        }
      };

      createWebhook();
    }
  }, [session?.access_token, tenantId]);

  // Auto-prompt onboarding message in chat if risk assessment not complete
  useEffect(() => {
    if (!tenantId || riskAssessmentComplete || onboardingMessageSent || messages.length > 0) return;

    const welcomeMessage = {
      role: 'assistant',
      content: "Welcome to Nexus! 🚀 Let's get you set up.\n\nFirst — do you have a Coinbase account? If not, I can help you create one. If you do, I'll guide you through connecting your API keys so I can check your balance and set up your risk profile.",
      id: 'onboarding-welcome-' + Date.now()
    };

    setMessages(prev => [welcomeMessage, ...prev]);
    setOnboardingMessageSent(true);
  }, [tenantId, riskAssessmentComplete, onboardingMessageSent, messages.length, setMessages]);

  // Trial grace period check
  useEffect(() => {
    if (!session?.user?.id) return;
    const checkGrace = async () => {
      const { data: userData } = await supabase
        .from('tenant_users')
        .select('tenants(created_at)')
        .eq('auth_user_id', session.user.id)
        .single();

      if (userData?.tenants?.created_at) {
        const created = new Date(userData.tenants.created_at);
        const now = new Date();
        const daysSinceCreation = (now - created) / (1000 * 60 * 60 * 24);
        // Trial is 7 days, grace period is 3 days after trial ends
        if (daysSinceCreation > 7 && daysSinceCreation <= 10) {
          const daysLeft = Math.ceil(10 - daysSinceCreation);
          setGraceBanner({ daysLeft });
        } else {
          setGraceBanner(null);
        }
      }
    };
    checkGrace();
  }, [session?.user?.id, supabase]);

  const fetchData = useCallback(async () => {
    // Guard: don't fetch data without tenant_id to prevent cross-tenant leakage
    if (!tenantId) {
      console.log("[FETCH DATA] No tenant_id yet, skipping fetch to prevent cross-tenant data leakage.");
      return;
    }

    try {
      // Build queries with tenant_id filtering and explicit limits
      // (prevents default 1000-row Supabase cap from silently truncating data)
      let logsQuery = supabase.from('trade_logs').select('*').order('created_at', { ascending: false }).limit(2000);
      let configsQuery = supabase.from('strategy_config').select('*');
      let scansQuery = supabase.from('scan_results').select('*').order('created_at', { ascending: false }).limit(25);
      let sessionLogsQuery = supabase.from('agent_session_logs').select('*').order('timestamp', { ascending: false }).limit(200);

      // Add tenant_id filtering if available
      if (tenantId) {
        logsQuery = logsQuery.eq('tenant_id', tenantId);
        configsQuery = configsQuery.eq('tenant_id', tenantId);
        scansQuery = scansQuery.eq('tenant_id', tenantId);
        sessionLogsQuery = sessionLogsQuery.eq('tenant_id', tenantId);
      }

      const [logsRes, configsRes, scansRes, sessionLogsRes] = await Promise.all([
          logsQuery,
          configsQuery,
          scansQuery,
          sessionLogsQuery
      ]);

      // Deep compare to prevent unnecessary re-renders that cause flickering
      const newLogs = logsRes.data || [];
      const newConfigs = configsRes.data || [];
      setTradeLogs(prev => JSON.stringify(prev) === JSON.stringify(newLogs) ? prev : newLogs);
      console.log("[FETCH DATA] tradeLogs updated with", newLogs.length, "items.");
      setActiveStrategies(prev => JSON.stringify(prev) === JSON.stringify(newConfigs) ? prev : newConfigs);
      setScanStream(prev => JSON.stringify(prev) === JSON.stringify(scansRes.data || []) ? prev : (scansRes.data || []));
      setSessionLogs(prev => JSON.stringify(prev) === JSON.stringify(sessionLogsRes.data || []) ? prev : (sessionLogsRes.data || []));
      
      setLoading(false); 

      fetch(`/api/portfolio?asset=${activeAsset}`, {
          headers: { 'Authorization': `Bearer ${session?.access_token}` }
      })
          .then(res => res.json())
          .then(data => {
              if (data) {
                  setPortfolio(data);
                  if (data.price > 0) setLivePrice(data.price);
              }
          })
          .catch(e => console.warn("[NEXUS SYNC] Portfolio API delayed:", e.message));

      fetch('/api/coinbase-sync', {
          headers: { 'Authorization': `Bearer ${session?.access_token}` }
      })
          .then(res => res.json())
          .then(data => {
              if (data) {
                  setLivePositions(data.positions || []);
                  setLiveOrders(data.orders || []);
              }
          })
          .catch(e => console.warn("[NEXUS SYNC] Exchange API delayed:", e.message));

      fetch(`/api/get-strategies-for-asset?asset=${activeAsset}`, {
          headers: { 'Authorization': `Bearer ${session?.access_token}` }
      })
      .then(res => res.json())
      .then(data => {
          if (data && data.strategies) {
              setStrategyMetadata(data.strategies);
          }
      })
      .catch(e => console.warn("[NEXUS SYNC] Strategy Metadata API delayed:", e.message));

      // 🟢 PUSH AM11 — Shadow book loader (same cadence as tradeLogs so the
      // two ledgers stay in sync). SIM-ONLY rows from shadow_portfolio.
      if (session?.access_token) {
        fetch('/api/shadow-trades', {
            headers: { 'Authorization': `Bearer ${session?.access_token}` }
        })
        .then(res => res.json())
        .then(data => {
            const next = data.trades || [];
            setShadowTrades(prev => JSON.stringify(prev) === JSON.stringify(next) ? prev : next);
        })
        .catch(e => console.warn("[NEXUS SYNC] Shadow Trades API delayed:", e.message));
      }

    } catch (e) { 
      console.error("[NEXUS FATAL] DB Fetch Error:", e); 
      setLoading(false); 
    }
  }, [activeAsset, supabase, tenantId, session?.access_token]);

  useEffect(() => {
    // Debug log for fetchData calls
    console.log("[FETCH DATA] fetchData triggered.");
    fetchData();
    const int = setInterval(() => {
        console.log("[FETCH DATA] fetchData interval triggered.");
        fetchData();
    }, 8000);
    return () => clearInterval(int);
  }, [fetchData]);

  // 🟢 AM74 — ONBOARDING STATE + NUDGE (rule-based, no LLM). Derived from existing
  // rows: tenant_settings + strategy_config. The widget shows the first incomplete
  // step; the nudge toast fires once per session when a rule matches.
  const onboardingState = useMemo(
    () => computeOnboardingState({ settings: onboardingRisk, strategies: activeStrategies }),
    [onboardingRisk, activeStrategies]
  );
  const onboardingNextStep = useMemo(() => nextOnboardingStep(onboardingState), [onboardingState]);
  const onboardingNudge = useMemo(() => {
    if (!onboardingRisk) return null;
    const createdMs = onboardingRisk.created_at ? new Date(onboardingRisk.created_at).getTime() : Date.now();
    const tenantAgeDays = Math.max(0, Math.floor((Date.now() - createdMs) / 86400000));
    const lastScanMs = latestScan?.created_at ? new Date(latestScan.created_at).getTime() : null;
    const lastActivityDays = lastScanMs ? Math.floor((Date.now() - lastScanMs) / 86400000) : null;
    return evaluateNudge({ state: onboardingState, tenantAgeDays, lastActivityDays });
  }, [onboardingRisk, onboardingState, latestScan]);

  // 🟢 AM74 — silent-strategy liveness: "Waiting for signal — last scanned Xm ago".
  const lastScanAgeLabel = useMemo(() => {
    const ts = latestScan?.created_at;
    if (!ts) return null;
    const mins = Math.max(0, Math.floor((Date.now() - new Date(ts).getTime()) / 60000));
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    return `${Math.floor(hrs / 24)}d ago`;
  }, [latestScan]);

  useEffect(() => {
     const dbAssets = new Set([...assetsList, ...tradeLogs.map(l => l.symbol), ...activeStrategies.map(s => s.asset)]);
     const uniqueAssets = Array.from(dbAssets).filter(Boolean);
     if (uniqueAssets.length > assetsList.length) setAssetsList(uniqueAssets);
  }, [tradeLogs, activeStrategies, assetsList]);

  const handleAddAsset = (assetToAdd) => {
      const newAsset = assetToAdd.trim().toUpperCase();
      if(newAsset && !assetsList.includes(newAsset)) {
          setAssetsList(prev => [newAsset, ...prev]);
      }
      setActiveAsset(newAsset);
  };

  const handleToggleStrategy = async (configId, currentState) => {
      try {
          // Only ONE strategy may run per asset at a time. When the user tries to
          // ACTIVATE a strategy (currentState === false) while another strategy on
          // the SAME asset is already active, block it and explain why instead of
          // silently failing.
          if (!currentState) {
              const target = activeStrategies.find(s => s.id === configId);
              if (target) {
                  const conflict = activeStrategies.find(s =>
                      s.id !== configId &&
                      s.is_active &&
                      normalizeAssetSymbol(s.asset) === normalizeAssetSymbol(target.asset)
                  );
                  if (conflict) {
                      const conflictName = (conflict.strategy || 'another strategy').replace('_V1', '');
                      alert(
                          `Only one strategy can run per asset.\n\n` +
                          `"${conflictName}" is already active on ${normalizeAssetSymbol(target.asset)}. ` +
                          `Pause it first, then activate this strategy.`
                      );
                      return;
                  }
              }
          }
          await supabase.from('strategy_config').update({ is_active: !currentState }).eq('id', configId);
          fetchData(); 
      } catch (err) {
          console.error("Failed to toggle strategy:", err);
      }
  };


  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' }); 
  }, [messages]);

  const handleClosePosition = async (trade) => {
    const confirmClose = window.confirm(`Liquidate ${trade.side} position on ${trade.strategy_id || 'Exchange'}?`);
    if (!confirmClose) return;
    const closingSide = (trade.side === 'BUY' || trade.side === 'LONG') ? 'SELL' : 'BUY';
    // Live exchange positions are NOT rows in trade_logs — they're synthesized
    // from the broker's open positions and have no `id`. Flag them so the API
    // closes them by symbol/side/qty (reduce-only) instead of looking up a
    // trade_logs row that doesn't exist (which caused the "Missing required
    // fields: trade_id" error).
    const isLiveExchange = trade.execution_mode === 'LIVE (EXCHANGE)' || !trade.id;
    try {
      const closeRes = await fetch('/api/close-position', {
        method: 'POST',
        headers: { 
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session?.access_token}`
        },
        body: JSON.stringify({
          trade_id: trade.id || null,
          symbol: trade.symbol,
          side: closingSide,
          qty: trade.qty,
          price: livePrice || 0,
          execution_mode: trade.execution_mode || 'PAPER',
          is_live_exchange: isLiveExchange
        })
      });
      if (closeRes.ok) {
        fetchData();
      } else {
        const err = await closeRes.json();
        alert(`Error closing position: ${err.error}`);
      }
    } catch (e) {
      alert(`Error closing position: ${e.message}`);
    }
  };

  const handleCancelOrder = async (order) => {
      const confirmCancel = window.confirm(`Cancel pending ${order.side} limit order for ${order.symbol}?`);
      if (!confirmCancel) return;
      
      try {
          await fetch('/api/cancel-order', {
              method: 'POST',
              headers: { 
                  'Content-Type': 'application/json',
                  'Authorization': `Bearer ${session?.access_token}`
              },
              body: JSON.stringify({ order_ids: [order.order_id] })
          });
          fetchData(); 
      } catch (e) {
          console.error("Cancel Order Failed:", e);
      }
  };

  const handleManualSubmit = async (e) => {
    e.preventDefault();
    if (!localInput?.trim() || isLoading) return;
    
    const content = localInput;
    setLocalInput(''); 
    
    try {
        await append({ role: 'user', content });
    } catch (err) {
        console.error("Append Fault:", err);
    }
  };

  const handleStrategySelect = async (stratId) => {
    await append({ role: 'user', content: `Brief me on the ${stratId} strategy currently running on ${activeAsset}.` });
  };

  const openStrategyEditor = (strat) => {
    // AM88 — router host rows open the plain-language Group Settings editor in
    // StrategyGroupsPanel instead of the raw field editor (protects router_candidates).
    if (strat?.parameters?.router_managed === true) {
      document.getElementById('strategy-groups-panel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      window.dispatchEvent(new CustomEvent('nexus:edit-router-group', { detail: { configId: strat.id } }));
      return;
    }
    setEditingStrategy(strat);
    setEditingParameters(normalizeParametersForEditor(strat.parameters));
    setEditingExecutionMode(strat.execution_mode || 'PAPER');
    setEditModalOpen(true);
  };

  const saveStrategyChanges = async () => {
    if (!editingStrategy) return;
    try {
      const flatParams = flattenParametersForSave(editingParameters);
      // FIX 41: client-side TF allowlist — the dashboard editor writes directly
      // to Supabase and bypasses strategy-config-update.js, so guard here too.
      const tfErrors = validateTfParams(flatParams, editingParameters);
      if (tfErrors.length > 0) {
        alert(`❌ Invalid timeframe config:\n${tfErrors.join('\n')}`);
        return;
      }
      // Push F: client-side veto_cooldown_minutes validation (editor saves directly
      // to Supabase, bypassing strategy-config-update.js). Integer 1–1440 or cleared.
      const rawVeto = flatParams.veto_cooldown_minutes;
      if (rawVeto !== undefined && rawVeto !== null && rawVeto !== '') {
        const v = Number(rawVeto);
        if (!Number.isInteger(v) || v < 1 || v > 1440) {
          alert('❌ Veto Cooldown must be an integer between 1 and 1440 minutes (or empty to use the TF-scaled default).');
          return;
        }
        flatParams.veto_cooldown_minutes = v;
      } else {
        delete flatParams.veto_cooldown_minutes; // cleared → TF-scaled default
      }
      // 🟢 AM72 — strip any legacy/duplicate-truth key before the write (defensive:
      // the editor already filters them, but the save is the last gate). Computed
      // AFTER the veto normalization so the sanitized blob reflects the final values.
      const cleanParams = sanitizeParameters(flatParams);
      const { error } = await supabase
        .from('strategy_config')
        .update({
          parameters: cleanParams,
          execution_mode: editingExecutionMode,
          last_updated: new Date().toISOString()
        })
        .eq('id', editingStrategy.id);

      if (error) {
        console.error('Failed to update strategy:', error);
        alert(`❌ Failed to update strategy: ${error.message}`);
      } else {
        console.log('[DEBUG] Strategy updated successfully');
        alert('✅ Strategy updated successfully');
        setEditModalOpen(false);
        fetchData(); // Refresh data
      }
    } catch (err) {
      console.error('Failed to save strategy changes:', err);
      alert('❌ Failed to save strategy changes');
    }
  };

  // FIX: Filter strategies by normalized asset symbol for consistency
  const currentAssetStrategies = useMemo(() => {
    const normalizedActiveAsset = normalizeAssetSymbol(activeAsset);
    // AM88 — on a router-managed asset, its inactive parameter-template rows (e.g.
    // config 226 Bollinger) are NOT standalone strategies and must never show up
    // as "OFF" cards that users try to turn on (which rightly 409s).
    const hasRouterHost = activeStrategies.some(s =>
      s.parameters?.router_managed === true && normalizeAssetSymbol(s.asset) === normalizedActiveAsset
    );
    return activeStrategies.filter(s =>
      normalizeAssetSymbol(s.asset) === normalizedActiveAsset &&
      !(hasRouterHost && !s.is_active)
    );
  }, [activeStrategies, activeAsset, normalizeAssetSymbol]);

  // 🟢 AM70 — fetch the ACTIVE asset's venue-native facts (ordermin / initial_margin /
  // contract_size / leverage arrays) so the strategy card can render the same
  // facts-grid language as the scanner's Instrument Card. Honest-absent on failure.
  useEffect(() => {
    const vk = venueFromAssetId(activeAsset);
    if (!vk || !session?.access_token) { setActiveAssetFacts(null); return; }
    let cancelled = false;
    fetch(`/api/available-assets?exchange=${vk}`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    })
      .then(r => r.json())
      .then(d => {
        if (cancelled) return;
        const p = (d.products || []).find(x => x.id === activeAsset);
        setActiveAssetFacts(p || null);
      })
      .catch(() => { if (!cancelled) setActiveAssetFacts(null); });
    return () => { cancelled = true; };
  }, [activeAsset, session?.access_token]);

  // 🟢 AM73 — ORDER-READINESS probe for the active krakenspot asset. The route
  // negative-caches 30s. Non-krakenspot venues clear the rows.
  const activeReadinessLeverage = currentAssetStrategies[0]?.parameters?.leverage;
  useEffect(() => {
    const vk = venueFromAssetId(activeAsset);
    if (vk !== 'krakenspot' || !session?.access_token) { setActiveReadiness(null); return; }
    let cancelled = false;
    const lev = parseInt(activeReadinessLeverage, 10);
    fetch('/api/kraken-spot-test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({ pair: activeAsset, leverage: Number.isFinite(lev) ? lev : 1 }),
    })
      .then(r => r.json())
      .then(d => { if (!cancelled) setActiveReadiness(d?.ok && Array.isArray(d.rows) ? d.rows : null); })
      .catch(() => { if (!cancelled) setActiveReadiness(null); });
    return () => { cancelled = true; };
  }, [activeAsset, session?.access_token, activeReadinessLeverage]);

  // 🟢 AM70 — auto-dismiss the card toast (~4s), mirroring the scanner's showToast.
  useEffect(() => {
    if (!cardToast) return;
    const t = setTimeout(() => setCardToast(null), 4000);
    return () => clearTimeout(t);
  }, [cardToast]);

  // 🟢 AM70 — Borrowing-chip deploy from the strategy card. POSTs the SAME
  // subscribe-strategy endpoint the scanner uses; AM69's narrow whitelist merge
  // applies ONLY {qty, leverage} over the existing parameters (brain keys untouched).
  // Rejects render as a toast — never silent.
  const deployCardLeverage = async (strat, chip) => {
    const vk = venueFromAssetId(strat.asset);
    try {
      const res = await fetch('/api/subscribe-strategy', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session?.access_token}`,
        },
        body: JSON.stringify({
          asset: strat.asset,
          strategy: strat.strategy,
          exchange: vk || 'krakenspot',
          product_type: vk === 'krakenspot' ? 'SPOT' : 'FUTURES',
          // 🟢 AM72 — execution_mode is a TOP-LEVEL body field (the column is the
          // mode truth). It must NEVER ride inside the parameters blob.
          execution_mode: strat.execution_mode || 'PAPER',
          parameters: {
            qty: strat.parameters?.qty,
            leverage: chip === 'none' ? '1' : String(chip),
          },
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setCardToast({ kind: 'error', text: data.error || 'Failed to update leverage' });
        return;
      }
      setCardToast({ kind: 'success', text: `Leverage set to ${chip === 'none' ? CASH_CHIP_LABEL : `${chip}×`}` });
      fetchData();
    } catch (e) {
      setCardToast({ kind: 'error', text: 'Failed to update leverage' });
    }
  };

  // Swipe handlers for active matrix card strategy cycling
  const swipeHandlers = useSwipeable({
    onSwipedLeft: () => {
      if (currentAssetStrategies.length > 1) {
        setCurrentStrategyIndex(prev => (prev + 1) % currentAssetStrategies.length);
      }
    },
    onSwipedRight: () => {
      if (currentAssetStrategies.length > 1) {
        setCurrentStrategyIndex(prev => (prev - 1 + currentAssetStrategies.length) % currentAssetStrategies.length);
      }
    },
    trackMouse: true,
    preventScrollOnSwipe: true
  });

  const paperPositions = useMemo(() => debouncedTradeLogs.filter(log => 
    (log.exit_price == null) && // explicit null check: exit_price === 0 means CLOSED AT ZERO, not open
    log.execution_mode === 'PAPER' &&
    normalizeAssetSymbol(log.symbol) === normalizeAssetSymbol(activeAsset)
  ), [debouncedTradeLogs, activeAsset, normalizeAssetSymbol]);
  
  const formattedLivePositions = useMemo(() => livePositions.map(pos => ({
      side: pos.side === 'LONG' ? 'BUY' : 'SELL',
      entry_price: parseFloat(pos.vwap || 0),
      qty: parseFloat(pos.size || pos.number_of_contracts || 0),
      symbol: pos.product_id,
      execution_mode: 'LIVE (EXCHANGE)',
      strategy_id: 'ACTIVE_DERIVATIVE',
      pnl: parseFloat(pos.unrealized_pnl || 0),
      tp_price: pos.tp_price ? parseFloat(pos.tp_price) : null,
      sl_price: pos.sl_price ? parseFloat(pos.sl_price) : null,
      created_at: new Date().toISOString(),
      reason: ''
  })), [livePositions]);

  const openPositions = useMemo(() => [...formattedLivePositions, ...paperPositions], [formattedLivePositions, paperPositions]);
  
  const tradeHistory = useMemo(() => debouncedTradeLogs.filter(log => 
    (log.exit_price != null) && // explicit null check: exit_price === 0 is a valid close, not "open"
    normalizeAssetSymbol(log.symbol) === normalizeAssetSymbol(activeAsset)
  ), [debouncedTradeLogs, activeAsset, normalizeAssetSymbol]);
  
  const openOrders = useMemo(() => liveOrders.map(ord => ({
      order_id: ord.order_id, 
      side: ord.side,
      entry_price: parseFloat(ord.order_configuration?.limit_limit_gtc?.limit_price || 0),
      qty: parseFloat(ord.order_configuration?.limit_limit_gtc?.base_size || 0),
      symbol: ord.product_id,
      execution_mode: 'PENDING_LIMIT',
      strategy_id: 'AWAITING_FILL',
      created_at: ord.created_time || new Date().toISOString()
  })), [liveOrders]);

  useEffect(() => {
    if (!chartContainerRef.current) return;
    
    const isLight = theme === 'light';
    const chart = createChart(chartContainerRef.current, {
        layout: { background: { type: 'solid', color: 'transparent' }, textColor: isLight ? '#475569' : '#94a3b8' },
        grid: { vertLines: { color: isLight ? 'rgba(0,0,0,0.06)' : 'rgba(255,255,255,0.03)' }, horzLines: { color: isLight ? 'rgba(0,0,0,0.06)' : 'rgba(255,255,255,0.03)' } },
        crosshair: { mode: CrosshairMode.Normal },
        timeScale: { timeVisible: true, secondsVisible: false, borderColor: isLight ? 'rgba(0,0,0,0.1)' : 'rgba(255,255,255,0.1)' },
        rightPriceScale: { borderColor: isLight ? 'rgba(0,0,0,0.1)' : 'rgba(255,255,255,0.1)' },
        autoSize: true,
    });

    const series = chart.addSeries(CandlestickSeries, {
        upColor: '#10b981', downColor: '#ef4444',
        borderVisible: false,
        wickUpColor: '#10b981', wickDownColor: '#ef4444'
    });

    const volumeSeries = chart.addSeries(HistogramSeries, {
        color: '#26a69a',
        priceFormat: { type: 'volume' },
        priceScaleId: '',
        visible: true, 
    });
    
    chart.priceScale('').applyOptions({
        scaleMargins: { top: 0.8, bottom: 0 },
    });

    const markersPlugin = createSeriesMarkers(series, []);

    // Drawing anchoring is handled by <ChartDrawingLayer/>, which subscribes to
    // the chart's own pan/zoom/crosshair events and re-projects every drawing
    // from its time/price anchors. No imperative DOM repositioning here.

    chartRef.current = chart;
    seriesRef.current = series;
    volumeSeriesRef.current = volumeSeries;
    seriesMarkersRef.current = markersPlugin; 

    // 🟢 THE UPGRADE: Infinite Scroll / Lazy Loading
    // 🛠️ Read asset/timeframe from refs, not closure variables. Refs always hold
    // the CURRENT selection so we never stitch BTC candles into an ETH chart.
    // Also snapshot the requesting asset+TF and bail if either changes while the
    // older-data fetch is in flight (otherwise stale data lands on a new chart).
    chart.timeScale().subscribeVisibleTimeRangeChange(async (newRange) => {
        if (!newRange || !seriesRef.current || isLoadingOlderRef.current) return;

        const currentData = allChartDataRef.current;
        if (currentData.length === 0) return;

        const tfMap = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '6h': 21600, '1d': 86400 };
        const requestAsset = activeAssetRef.current;
        const requestTf = chartTimeframeRef.current;
        const granularity = tfMap[requestTf] || 60;
        if (!requestAsset) return;
        const firstCandleTime = currentData[0].time;

        // Fetch when user is within 50 candles of the left edge
        if (newRange.from <= firstCandleTime + (granularity * 50)) {
            isLoadingOlderRef.current = true;
            const endTime = firstCandleTime;

            try {
                console.log(`[CHART] Stitching older ${requestAsset} (${requestTf}) before ${new Date(endTime * 1000).toLocaleString()}...`);
                const res = await fetch(`/api/chart-data?asset=${requestAsset}&granularity=${granularity}&end=${endTime}&limit=1000`);
                // 🛡️ If the user switched asset OR timeframe while we were fetching,
                // discard this response — it would corrupt the new chart's data.
                if (activeAssetRef.current !== requestAsset || chartTimeframeRef.current !== requestTf) {
                    return;
                }
                if (res.ok) {
                    const olderData = await res.json();
                    if (Array.isArray(olderData) && olderData.length > 0) {
                        const merged = [...olderData, ...currentData].sort((a, b) => a.time - b.time);

                        // Deduplicate merged set
                        const seen = new Set();
                        const uniqueMerged = merged.filter(d => {
                            if (seen.has(d.time)) return false;
                            seen.add(d.time);
                            return true;
                        });

                        // Final guard before mutating the live series.
                        if (activeAssetRef.current !== requestAsset || chartTimeframeRef.current !== requestTf) return;

                        allChartDataRef.current = uniqueMerged;
                        seriesRef.current.setData(uniqueMerged);

                        const volumeData = uniqueMerged.map(c => ({
                            time: c.time, value: c.volume,
                            color: c.close >= c.open ? 'rgba(16, 185, 129, 0.4)' : 'rgba(239, 68, 68, 0.4)'
                        }));
                        volumeSeriesRef.current.setData(volumeData);
                    }
                }
            } catch (e) {
                console.error("Failed to load older data", e);
            } finally {
                setTimeout(() => { isLoadingOlderRef.current = false; }, 1000); // Cooldown
            }
        }
    });

    const handleResize = () => {
        if(chartContainerRef.current) {
            chart.applyOptions({ width: chartContainerRef.current.clientWidth, height: chartContainerRef.current.clientHeight });
        }
    };
    
    const resizeObserver = new ResizeObserver(handleResize);
    resizeObserver.observe(chartContainerRef.current);

    return () => {
        resizeObserver.disconnect();
        chart.remove();
        seriesMarkersRef.current?.setMarkers([]); // Ensure markers are cleared on unmount/re-init
        priceLinesRef.current = []; // Clear price lines ref
        volumeLinesRef.current = []; // Clear volume lines ref
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 🛠️ Keep the closure-safe refs in sync with React state so the chart's
  // long-lived lazy-loader (subscribeVisibleTimeRangeChange, registered once)
  // always reads the CURRENT asset / timeframe — not the value captured at mount.
  useEffect(() => { activeAssetRef.current = activeAsset; }, [activeAsset]);
  useEffect(() => { chartTimeframeRef.current = chartTimeframe; }, [chartTimeframe]);

  // Update chart theme when toggling light/dark mode without recreating the chart
  useEffect(() => {
    if (!chartRef.current) return;
    const isLight = theme === 'light';
    chartRef.current.applyOptions({
      layout: { textColor: isLight ? '#475569' : '#94a3b8' },
      grid: { vertLines: { color: isLight ? 'rgba(0,0,0,0.06)' : 'rgba(255,255,255,0.03)' }, horzLines: { color: isLight ? 'rgba(0,0,0,0.06)' : 'rgba(255,255,255,0.03)' } },
      timeScale: { borderColor: isLight ? 'rgba(0,0,0,0.1)' : 'rgba(255,255,255,0.1)' },
      rightPriceScale: { borderColor: isLight ? 'rgba(0,0,0,0.1)' : 'rgba(255,255,255,0.1)' },
    });
  }, [theme]); 

  useEffect(() => {
    let isMounted = true;
    let intervalId;

    // 🟢 Reset chart state when asset or timeframe changes
    allChartDataRef.current = [];
    isLoadingOlderRef.current = false;
    if (seriesRef.current) seriesRef.current.setData([]);
    if (volumeSeriesRef.current) volumeSeriesRef.current.setData([]);
    if (seriesMarkersRef.current) seriesMarkersRef.current.setMarkers([]);

    const loadChartData = async (isLiveTick = false) => {
        if(!seriesRef.current || !volumeSeriesRef.current || !chartRef.current) return;

        const tfMap = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '6h': 21600, '1d': 86400 };
        const granularity = tfMap[chartTimeframe] || 60;

        try {
            // If live tick, we just want the latest. If full load, we want the first batch.
            const res = await fetch(`/api/chart-data?asset=${activeAsset}&granularity=${granularity}&limit=1000&deepCache=true`);
            if(!res.ok) throw new Error("Chart proxy failed");
            
            const data = await res.json();
            if(!isMounted) return;

            if (!Array.isArray(data) || data.length === 0) {
                if (!isLiveTick) {
                    console.log("[CHART DEBUG] No chart data or empty array. Clearing series.");
                    seriesRef.current.setData([]);
                    volumeSeriesRef.current.setData([]);
                    allChartDataRef.current = [];
                    seriesMarkersRef.current.setMarkers([]);
                    setNoChartData(true);
                }
                return;
            }

            if (!isLiveTick) setNoChartData(false);

            if (isLiveTick) {
                const latestCandle = data[data.length - 1];
                seriesRef.current.update(latestCandle);
                
                // Update local ref as well
                const lastIdx = allChartDataRef.current.length - 1;
                if (lastIdx >= 0 && allChartDataRef.current[lastIdx].time === latestCandle.time) {
                    allChartDataRef.current[lastIdx] = latestCandle;
                } else {
                    allChartDataRef.current.push(latestCandle);
                }

                volumeSeriesRef.current.update({
                    time: latestCandle.time,
                    value: latestCandle.volume,
                    color: latestCandle.close >= latestCandle.open ? 'rgba(16, 185, 129, 0.4)' : 'rgba(239, 68, 68, 0.4)'
                });
            } else {
                seriesMarkersRef.current.setMarkers([]); 
                seriesRef.current.setData(data);
                allChartDataRef.current = data;

                // 🟢 THE FIX: Force absolute Y-axis reset to snap to new price range
                if (!isLiveTick) {
                    chartRef.current.timeScale().fitContent();
                    chartRef.current.priceScale('right').applyOptions({
                        autoScale: true,
                    });
                }
                
                const volumeData = data.map(c => ({
                    time: c.time,
                    value: c.volume,
                    color: c.close >= c.open ? 'rgba(16, 185, 129, 0.4)' : 'rgba(239, 68, 68, 0.4)'
                }));
                volumeSeriesRef.current.setData(volumeData);
            }
        } catch(e) { console.error("Chart Fetch Error:", e); }
    };

    loadChartData(false);
    intervalId = setInterval(() => loadChartData(true), 3000);

    return () => {
        isMounted = false;
        clearInterval(intervalId);
    };
  }, [activeAsset, chartTimeframe, normalizeAssetSymbol]);

  useEffect(() => {
      if (!seriesRef.current || !seriesMarkersRef.current || !debouncedTradeLogs || debouncedTradeLogs.length === 0 || !showMarkers) {
          seriesMarkersRef.current?.setMarkers([]); // Clear markers if conditions not met
          return;
      }
      seriesMarkersRef.current.setMarkers([]); // Proactive clear at start of effect

      try {
          const markers = [];
          const secondsMap = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '6h': 21600, '1d': 86400 };
          const granularity = secondsMap[chartTimeframe] || 60;
          
          const currentData = seriesRef.current.data();
          if (!currentData || currentData.length === 0) return;
          
          const candleTimesArray = currentData.map(c => c.time);
          const usedTimes = new Set();
          
          // Filter logs to only include those matching the active asset
          const assetLogs = debouncedTradeLogs.filter(log => 
            normalizeAssetSymbol(log.symbol) === normalizeAssetSymbol(activeAsset)
          );
          
          [...assetLogs].reverse().forEach(log => {
              if (log.created_at) {
                  let rawTime = Math.floor(new Date(log.created_at).getTime() / 1000);
                  let snappedTime = candleTimesArray.reduce((prev, curr) => 
                      Math.abs(curr - rawTime) < Math.abs(prev - rawTime) ? curr : prev
                  );
                  
                  if (Math.abs(snappedTime - rawTime) <= granularity * 2) {
                      while(usedTimes.has(snappedTime)) snappedTime++; 
                      usedTimes.add(snappedTime);

                      const isBuy = log.side === 'BUY' || log.side === 'LONG';
                      const isShadow = log.execution_mode === 'SHADOW';
                      const entryPrice = log.entry_price ? `$${parseFloat(log.entry_price).toFixed(2)}` : '';

                      markers.push({
                          time: snappedTime,
                          position: isBuy ? 'belowBar' : 'aboveBar',
                          color: isShadow ? '#64748b' : (isBuy ? '#10b981' : '#ef4444'),
                          shape: isBuy ? 'arrowUp' : 'arrowDown',
                          text: isShadow ? '👻 VETO' : `${isBuy ? 'BUY' : 'SELL'} ${entryPrice}`
                      });
                  }
              }

              if (log.exit_time && log.execution_mode !== 'SHADOW') {
                  let rawExitTime = Math.floor(new Date(log.exit_time).getTime() / 1000);
                  let snappedExitTime = candleTimesArray.reduce((prev, curr) => 
                      Math.abs(curr - rawExitTime) < Math.abs(prev - rawExitTime) ? curr : prev
                  );

                  if (Math.abs(snappedExitTime - rawExitTime) <= granularity * 2) {
                      while(usedTimes.has(snappedExitTime)) snappedExitTime++; 
                      usedTimes.add(snappedExitTime);

                      const isBuy = log.side === 'BUY' || log.side === 'LONG';
                      const exitPosition = isBuy ? 'aboveBar' : 'belowBar';
                      const exitShape = isBuy ? 'arrowDown' : 'arrowUp';
                      const pnlText = log.pnl ? ` $${parseFloat(log.pnl).toFixed(2)}` : '';
                      
                      let text = 'CLOSE';
                      let color = '#94a3b8'; 
                      const reason = log.reason || '';

                      if (reason.includes('REVERSAL')) {
                          text = '⚡ REVERSAL'; color = '#a855f7';
                      } else if (reason.includes('TRIPWIRE')) {
                          text = '🛡️ TRIPWIRE'; color = '#f59e0b';
                      } else if (reason.includes('TAKE_PROFIT') || (log.pnl > 0 && !reason.includes('STOP_LOSS'))) {
                          text = '🎯 TP'; color = '#10b981';
                      } else if (reason.includes('STOP_LOSS') || log.pnl < 0) {
                          text = '🛑 SL'; color = '#ef4444';
                      }

                      markers.push({
                          time: snappedExitTime,
                          position: exitPosition,
                          color: color,
                          shape: exitShape,
                          text: text + pnlText
                      });
                  }
              }
          });

          // 🛡️ AH1 — shadow-portfolio markers (additive; existing trade markers untouched).
          // Entry marker at veto_time, exit marker at sim_exit_time. Colors by verdict:
          // SAVED emerald, MISSED rose, NEUTRAL slate. Exit shape/text by sim_exit_reason.
          if (showShadow && shadowPortfolio.length > 0) {
              const shadowRows = shadowPortfolio.filter(row =>
                normalizeAssetSymbol(row.asset) === normalizeAssetSymbol(activeAsset)
              );
              // 🛡️ AK1 — exact-match the worker's sim_exit_reason strings. The old
              // includes() matching never matched 'SL' against 'STOP_LOSS'.
              const reasonLabel = {
                  'TP': '🎯 TP', 'SL': '🛑 SL', 'TRAIL': '📉 TRAIL', 'HORIZON': '⏳ HORIZON',
                  'TAKE_PROFIT': '🎯 TP', 'STOP_LOSS': '🛑 SL', 'TRIPWIRE': '🛡️ TRIPWIRE'
              };
              shadowRows.forEach(row => {
                  if (!row.veto_time) return;
                  const verdict = (row.verdict || 'NEUTRAL').toUpperCase();
                  const vColor = verdict === 'SAVED' ? '#10b981' : verdict === 'MISSED' ? '#f43f5e' : '#64748b';
                  const isLong = (row.signal_direction || '').toUpperCase().includes('LONG') || (row.signal_direction || '').toUpperCase() === 'BUY';
                  const entryPos = isLong ? 'belowBar' : 'aboveBar';
                  const exitPos = isLong ? 'aboveBar' : 'belowBar';
                  const price = row.veto_price ? `$${parseFloat(row.veto_price).toFixed(2)}` : '';
                  // 🛡️ AK1 — LIVE sim (no sim_exit_time yet): label the entry marker LIVE.
                  const isLiveSim = !row.sim_exit_time;
                  const entryText = isLiveSim ? `🛡️ LIVE ${isLong ? 'LONG' : 'SHORT'} ${price}` : `🛡️ ${verdict} ${price}`;

                  let rawTime = Math.floor(new Date(row.veto_time).getTime() / 1000);
                  let snappedTime = candleTimesArray.reduce((prev, curr) =>
                      Math.abs(curr - rawTime) < Math.abs(prev - rawTime) ? curr : prev
                  );
                  if (Math.abs(snappedTime - rawTime) <= granularity * 2) {
                      while(usedTimes.has(snappedTime)) snappedTime++;
                      usedTimes.add(snappedTime);
                      markers.push({
                          time: snappedTime,
                          position: entryPos,
                          color: vColor,
                          shape: isLong ? 'arrowUp' : 'arrowDown',
                          text: entryText
                      });
                  }

                  if (row.sim_exit_time) {
                      let rawExitTime = Math.floor(new Date(row.sim_exit_time).getTime() / 1000);
                      let snappedExitTime = candleTimesArray.reduce((prev, curr) =>
                          Math.abs(curr - rawExitTime) < Math.abs(prev - rawExitTime) ? curr : prev
                      );
                      if (Math.abs(snappedExitTime - rawExitTime) <= granularity * 2) {
                          while(usedTimes.has(snappedExitTime)) snappedExitTime++;
                          usedTimes.add(snappedExitTime);
                          const reason = (row.sim_exit_reason || '').toUpperCase();
                          const reasonKey = reasonLabel[reason] ? reason : Object.keys(reasonLabel).find(k => reason.includes(k));
                          const pnl = row.sim_pnl_usd != null ? parseFloat(row.sim_pnl_usd) : null;
                          const pnlText = pnl != null ? ` ${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}` : '';
                          markers.push({
                              time: snappedExitTime,
                              position: exitPos,
                              color: vColor,
                              shape: reasonKey === 'TP' || reasonKey === 'TAKE_PROFIT' ? 'circle' : reasonKey === 'SL' || reasonKey === 'STOP_LOSS' ? 'square' : 'arrowDown',
                              text: `${reasonLabel[reasonKey] || 'EXIT'}${pnlText}`
                          });
                      }
                  }
              });
          }

          markers.sort((a,b) => a.time - b.time);
          seriesMarkersRef.current.setMarkers(markers);

      } catch (e) { console.error("Chart Markers Error:", e); }

  }, [activeAsset, chartTimeframe, debouncedTradeLogs, normalizeAssetSymbol, openPositions, showMarkers, showShadow, shadowPortfolio]);

  // 🛡️ AK1 — refetch shadow rows whenever showShadow is ON: on toggle (onClick below)
  // AND when the chart data rebuilds (asset/timeframe change resets allChartDataRef and
  // re-runs this effect via its deps), so new vetos appear without re-toggling.
  useEffect(() => {
    if (!showShadow || !tenantId) return;
    let cancelled = false;
    (async () => {
      try {
        const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
        const { data, error } = await supabase
          .from('shadow_portfolio')
          .select('veto_time, veto_price, signal_direction, verdict, sim_exit_price, sim_exit_time, sim_exit_reason, sim_pnl_usd, sim_params, asset')
          .eq('tenant_id', tenantId)
          .gte('veto_time', since)
          .order('veto_time', { ascending: true });
        if (error) throw error;
        if (!cancelled) setShadowPortfolio(data || []);
      } catch (e) { console.error('Shadow portfolio refetch error:', e); }
    })();
    return () => { cancelled = true; };
  }, [showShadow, tenantId, activeAsset, chartTimeframe]);

  // 🛡️ AK1 — LIVE shadow TP/SL price lines. For rows with NO sim_exit_time (still in
  // sim), draw TP (emerald dashed) + SL (rose dashed) from sim_params and track the
  // created lines keyed by row id; remove them when the row resolves or toggle goes off.
  useEffect(() => {
    if (!seriesRef.current) return;
    // Remove every previously created shadow line.
    Object.values(shadowLinesRef.current).flat().forEach(pl => {
      try { seriesRef.current.removePriceLine(pl); } catch (e) { /* series swapped */ }
    });
    shadowLinesRef.current = {};

    if (!showShadow) return;

    try {
      shadowPortfolio.forEach(row => {
        if (row.sim_exit_time) return; // resolved — entry/exit markers only
        if (normalizeAssetSymbol(row.asset) !== normalizeAssetSymbol(activeAsset)) return;
        const params = row.sim_params;
        if (!params) return;
        const isLong = (row.signal_direction || '').toUpperCase().includes('LONG') || (row.signal_direction || '').toUpperCase() === 'BUY';
        const veto = parseFloat(row.veto_price);
        if (!veto || veto <= 0) return;

        // sim_params stores either absolute tp/sl prices or percents relative to veto_price.
        const tpAbs = params.tp_price != null ? parseFloat(params.tp_price) : (params.tp_pct != null ? veto * (1 + (isLong ? 1 : -1) * parseFloat(params.tp_pct) / 100) : null);
        const slAbs = params.sl_price != null ? parseFloat(params.sl_price) : (params.sl_pct != null ? veto * (1 - (isLong ? 1 : -1) * parseFloat(params.sl_pct) / 100) : null);

        const lines = [];
        if (tpAbs) {
          lines.push(seriesRef.current.createPriceLine({ price: tpAbs, color: '#10b981', lineWidth: 1, lineStyle: 2, title: 'TP' }));
        }
        if (slAbs) {
          lines.push(seriesRef.current.createPriceLine({ price: slAbs, color: '#f43f5e', lineWidth: 1, lineStyle: 2, title: 'SL' }));
        }
        if (lines.length > 0) shadowLinesRef.current[row.id || row.scan_id] = lines;
      });
    } catch (e) { console.error('Shadow price lines error:', e); }
  }, [showShadow, shadowPortfolio, activeAsset, normalizeAssetSymbol]);

  // TP/SL price lines effect (controlled by showPriceLines toggle)
  useEffect(() => {
    if (!seriesRef.current) return;

    // Clear existing TP/SL/trap price lines
    priceLinesRef.current.forEach(pl => seriesRef.current.removePriceLine(pl));
    priceLinesRef.current = [];

    if (!showPriceLines) return; // Don't draw TP/SL lines when toggled off

    try {
      // Draw TP/SL lines for open positions
      openPositions.forEach(pos => {
        if (pos.tp_price) {
          const tp = seriesRef.current.createPriceLine({ price: pos.tp_price, color: '#10b981', lineWidth: 2, lineStyle: 2, title: 'TP' });
          priceLinesRef.current.push(tp);
        }
        if (pos.sl_price) {
          const sl = seriesRef.current.createPriceLine({ price: pos.sl_price, color: '#ef4444', lineWidth: 2, lineStyle: 2, title: 'SL' });
          priceLinesRef.current.push(sl);
        }
      });

      // Draw trap price line for active strategy
      // Prefer a config that actually holds a live ghost order (trap_price set,
      // not expired, is_active first) so an inactive legacy config can never
      // shadow the active one.
      const currentStrat = activeStrategies.find(s =>
        normalizeAssetSymbol(s.asset) === normalizeAssetSymbol(activeAsset)
        && s.is_active
        && s.trap_price
        && (!s.trap_expires_at || new Date(s.trap_expires_at) > new Date())
      );
      if (currentStrat?.trap_price) {
        const tPrice = parseFloat(currentStrat.trap_price);
        const color = currentStrat.trap_side === 'BUY' ? '#10b981' : '#ef4444';
        const trapLine = seriesRef.current.createPriceLine({ price: tPrice, color: color, lineWidth: 2, lineStyle: 2, title: `👻 ${currentStrat.trap_side} TRAP` });
        priceLinesRef.current.push(trapLine);
      }
    } catch (err) {
      console.error("TP/SL Lines Drawing Error:", err);
    }
  }, [openPositions, activeStrategies, activeAsset, normalizeAssetSymbol, showPriceLines]);

  // Volume node lines effect (always on, independent of showPriceLines)
  useEffect(() => {
    if (!seriesRef.current) return;

    // Clear existing volume node lines
    volumeLinesRef.current.forEach(pl => seriesRef.current.removePriceLine(pl));
    volumeLinesRef.current = [];

    try {
      const assetScans = scanStream.filter(s => normalizeAssetSymbol(s.asset) === normalizeAssetSymbol(activeAsset));
      const latestAssetScan = assetScans.length > 0 ? assetScans[0] : null;
      if (latestAssetScan?.telemetry) {
        const t = latestAssetScan.telemetry;

        if (t.macro_poc && t.macro_poc !== "None") {
          const pl = seriesRef.current.createPriceLine({ price: parseFloat(t.macro_poc), color: '#f59e0b', lineWidth: 2, lineStyle: 0, title: 'MACRO POC' });
          volumeLinesRef.current.push(pl);
        }
        if (t.upper_macro_node && t.upper_macro_node !== "None") {
          const pl = seriesRef.current.createPriceLine({ price: parseFloat(t.upper_macro_node), color: '#94a3b8', lineWidth: 1, lineStyle: 1, title: 'UPPER NODE' });
          volumeLinesRef.current.push(pl);
        }
        if (t.lower_macro_node && t.lower_macro_node !== "None") {
          const pl = seriesRef.current.createPriceLine({ price: parseFloat(t.lower_macro_node), color: '#94a3b8', lineWidth: 1, lineStyle: 1, title: 'LOWER NODE' });
          volumeLinesRef.current.push(pl);
        }
      }
    } catch (err) {
      console.error("Volume Node Lines Error:", err);
    }
  }, [activeAsset, scanStream, normalizeAssetSymbol]);

  // Update header metrics when activeAsset or scanStream changes
  useEffect(() => {
    const activeAssetScans = scanStream.filter(s => normalizeAssetSymbol(s.asset) === normalizeAssetSymbol(activeAsset));
    const scan = activeAssetScans.length > 0 ? activeAssetScans[0] : null;
    
    setLatestScan(scan);
    const b = parseFloat(scan?.telemetry?.bids || 0);
    const a = parseFloat(scan?.telemetry?.asks || 0);
    const c = parseFloat(scan?.telemetry?.cvd || 0);
    
    setBids(b);
    setAsks(a);
    setCvd(c);
    
    const totalLiq = b + a;
    setTotalLiquidity(totalLiq);
    const targetPct = totalLiq > 0 ? (b / totalLiq) * 100 : 50;
    setTargetPercent(targetPct);
    
    console.log(`[DEBUG] Header metrics updated for ${activeAsset}: bids=${b}, asks=${a}, cvd=${c}`);
  }, [activeAsset, scanStream, normalizeAssetSymbol]);

  // Auto-load first active strategy when asset changes
  useEffect(() => {
    setCurrentStrategyIndex(0);
  }, [currentAssetStrategies, activeAsset]);

  const [liveBidPercent, setLiveBidPercent] = useState(50);

  useEffect(() => {
      setLiveBidPercent(targetPercent); 
      
      if (totalLiquidity === 0) return; 

      const jitterInterval = setInterval(() => {
          const microJitter = (Math.random() - 0.5) * 2; 
          setLiveBidPercent(prev => Math.max(1, Math.min(99, targetPercent + microJitter)));
      }, 1200);

      return () => clearInterval(jitterInterval);
  }, [targetPercent, totalLiquidity]);

  const isVeto = latestScan?.status === 'ORACLE VETO';
  const isResonant = latestScan?.status === 'RESONANT';
  const isExchangeActive = openPositions.length > 0 || openOrders.length > 0;


  // Apply filters to logs
  let displayLogs = [];
  let baseDisplayLogs = [];
  if (activeTab === 'POSITIONS') baseDisplayLogs = openPositions;
  else if (activeTab === 'TRADE_HISTORY') baseDisplayLogs = tradeHistory;
  else if (activeTab === 'OPEN_ORDERS') baseDisplayLogs = openOrders;
  // 🟢 PUSH AM11 — Shadow Trades tab renders the sim-only shadow book
  else if (activeTab === 'SHADOW_TRADES') baseDisplayLogs = shadowTrades;

  // Filter by strategy
  let filteredByStrategy = baseDisplayLogs;
  if (logStrategyFilter !== 'ALL') {
    filteredByStrategy = baseDisplayLogs.filter(log => log.strategy_id === logStrategyFilter);
  }

  // Filter by status (for trade history: WINNER/LOSER/SHADOW, for positions: ACTIVE, for orders: PENDING)
  let filteredByStatus = filteredByStrategy;
  if (logStatusFilter !== 'ALL') {
    // 🟢 PUSH AM11 — WINNER/LOSER apply to both Trade History and Shadow Trades.
    // The legacy 'SHADOW' (veto) execution_mode filter stays on TRADE_HISTORY only.
    if (activeTab === 'TRADE_HISTORY' || activeTab === 'SHADOW_TRADES') {
      if (logStatusFilter === 'WINNER') filteredByStatus = filteredByStrategy.filter(log => log.pnl > 0);
      else if (logStatusFilter === 'LOSER') filteredByStatus = filteredByStrategy.filter(log => log.pnl < 0);
      else if (logStatusFilter === 'SHADOW' && activeTab === 'TRADE_HISTORY') filteredByStatus = filteredByStrategy.filter(log => log.execution_mode === 'SHADOW');
    } else if (activeTab === 'POSITIONS') {
      if (logStatusFilter === 'ACTIVE') filteredByStatus = filteredByStrategy.filter(log => log.exit_price == null);
    } else if (activeTab === 'OPEN_ORDERS') {
      if (logStatusFilter === 'PENDING') filteredByStatus = filteredByStrategy.filter(log => log.execution_mode === 'PENDING_LIMIT');
    }
  }

  displayLogs = filteredByStatus;

  // Fetch risk profile preview, core memory settings, and public profile when profile modal opens
  useEffect(() => {
    if (!showProfileModal || !tenantId) return;
    const fetchRiskAndSettings = async () => {
      try {
        const { data } = await supabase
          .from('tenant_settings')
          .select('account_balance_usd, risk_per_trade_percent, max_position_size_usd, max_leverage, daily_roi_target_usd, max_concurrent_trades, share_memory')
          .eq('tenant_id', tenantId)
          .single();
        setRiskPreview(data || null);
        if (data && data.share_memory !== undefined) {
          setProfileShareMemory(data.share_memory !== false);
        }
      } catch (e) {
        setRiskPreview(null);
      }
    };
    const fetchPublicProfile = async () => {
      if (!session?.access_token) return;
      try {
        const res = await fetch('/api/public-profile', {
          headers: { 'Authorization': `Bearer ${session.access_token}` }
        });
        if (res.ok) {
          const profile = await res.json();
          setProfileLeaderboardOptIn(Boolean(profile.optIn));
          setProfileAlias(profile.alias || '');
        }
      } catch (e) {
        console.error('[INDEX] Failed to load public profile:', e);
      }
    };
    fetchRiskAndSettings();
    fetchPublicProfile();
  }, [showProfileModal, tenantId, supabase, session?.access_token]);

  const handleOpenBillingPortal = async () => {
    if (!session?.access_token) return;
    setPortalLoading(true);
    try {
      const res = await fetch('/api/create-portal-session', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`
        }
      });
      const data = await res.json();
      if (!res.ok) {
        alert(data.error || 'Failed to open billing portal');
        return;
      }
      if (data.url) {
        window.location.assign(data.url);
      }
    } catch (err) {
      alert(`Error opening billing portal: ${err.message}`);
    } finally {
      setPortalLoading(false);
    }
  };


  return (
    <div className="min-h-screen dark:bg-[#020617] dark:text-slate-200 bg-white text-slate-900 px-2 sm:px-4 py-4 font-sans flex flex-col gap-4 relative">
      
      {isDefconActive && (
          <div className="bg-red-500/20 border-b border-red-500/50 text-red-200 px-6 py-3 flex items-center justify-center gap-3 w-full animate-pulse z-50">
              <AlertTriangle size={18} className="text-red-400" />
              <span className="text-[11px] font-black uppercase tracking-widest">
                  DEFCON 3: OVERNIGHT MARGIN SWEEP APPROACHING. VERIFY CAPITAL OR FLATTEN OPEN DERIVATIVE POSITIONS.
              </span>
          </div>
      )}

      {loading && (
         <div className="absolute inset-0 z-50 dark:bg-[#020617]/90 bg-white/90 backdrop-blur-sm flex items-center justify-center font-mono text-indigo-500 animate-pulse uppercase tracking-[0.4em]">
             Establishing Nexus...
         </div>
      )}

      {/* Amber Billing Issue Banner (Active strategy paused or subscription inactive) */}
      {billingStatus && (billingStatus.active === false || (billingStatus.pausedCount > 0)) && (
        <div className="max-w-[1800px] w-full mx-auto mt-2 px-4 sm:px-0">
          <div className="bg-amber-600/20 border border-amber-500/40 rounded-2xl p-4 flex items-center justify-between">
            <div className="flex items-center gap-3">
              <AlertTriangle className="w-5 h-5 text-amber-400 flex-shrink-0" />
              <div>
                <p className="text-sm font-bold text-amber-300">⏸ Trading paused — billing issue.</p>
                <p className="text-xs text-amber-400/80">Update your payment method to resume trading activity.</p>
              </div>
            </div>
            <button
              onClick={handleOpenBillingPortal}
              disabled={portalLoading}
              className="text-[10px] font-black uppercase tracking-widest bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/50 px-4 py-2 rounded-lg transition-all flex-shrink-0 disabled:opacity-50"
            >
              {portalLoading ? 'Redirecting...' : 'Manage billing'}
            </button>
          </div>
        </div>
      )}

      {/* Free Trial Banner */}
      {billingTier === 'FREE_TRIAL' && !graceBanner && (!billingStatus || (billingStatus.active !== false && billingStatus.pausedCount === 0)) && (
        <div className="max-w-[1800px] w-full mx-auto mt-2 px-4 sm:px-0">
          <div className="bg-blue-600/20 border border-blue-500/30 rounded-2xl p-4 flex items-center justify-between">
            <div className="flex items-center gap-3">
              <AlertTriangle className="w-5 h-5 text-blue-400 flex-shrink-0" />
              <div>
                <p className="text-sm font-bold text-blue-300">Free Trial Active</p>
                <p className="text-xs text-blue-400/80">You are currently limited to 1 active strategy. Upgrade your plan to unlock more concurrent assets.</p>
              </div>
            </div>
            <Link href="/plans" className="text-[10px] font-black uppercase tracking-widest bg-blue-500/20 hover:bg-blue-500/30 text-blue-300 border border-blue-500/50 px-4 py-2 rounded-lg transition-all flex-shrink-0">
              View Plans
            </Link>
          </div>
        </div>
      )}

      {/* Trial Grace Period Banner */}
      {graceBanner && (
        <div className="max-w-[1800px] w-full mx-auto mt-2 px-4 sm:px-0">
          <div className="bg-amber-600/30 border border-amber-500/30 rounded-2xl p-4 flex items-center justify-between">
            <div className="flex items-center gap-3">
              <AlertTriangle className="w-5 h-5 text-amber-400 flex-shrink-0" />
              <div>
                <p className="text-sm font-bold text-amber-300">Your free trial has ended.</p>
                <p className="text-xs text-amber-400/80">You have {graceBanner.daysLeft} day{graceBanner.daysLeft !== 1 ? 's' : ''} to subscribe before your account is paused.</p>
              </div>
            </div>
            <Link href="/plans" className="text-[10px] font-black uppercase tracking-widest bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/50 px-4 py-2 rounded-lg transition-all flex-shrink-0">
              Subscribe Now
            </Link>
          </div>
        </div>
      )}

      {/* WEBHOOK ONBOARDING BANNER */}
      {onboardingWebhookResult && (
        <WebhookResultCard
          webhookUrl={onboardingWebhookResult.url}
          tradingViewPayload={onboardingWebhookResult.payload}
          strategy={onboardingWebhookResult.strategy}
          onDismiss={() => setOnboardingWebhookResult(null)}
        />
      )}

      <header id="dashboard-header" className="max-w-[1800px] w-full mx-auto flex justify-between items-center border-b dark:border-white/5 border-slate-300/5 pb-4 px-4 sm:px-0">
        <div className="flex items-center gap-2 sm:gap-4">
            <h1 className="text-lg sm:text-xl font-black italic tracking-tighter bg-gradient-to-r from-indigo-400 to-cyan-400 bg-clip-text text-transparent uppercase">Nexus</h1>
            <div className="hidden sm:block h-6 w-[1px] bg-white/10 mx-2" />
            <div className="hidden sm:flex items-center gap-2">
                <Link href="/audit" target="_blank" className="text-[10px] font-black uppercase tracking-widest bg-indigo-500/10 hover:bg-indigo-500/20 text-indigo-300 border border-indigo-500/20 px-3 py-1.5 rounded-lg transition-colors flex items-center gap-2">
                  <Shield className="w-3 h-3" /> Audit
                </Link>
                {/* 🟢 PUSH AM11 — /shadow-trades nav link removed; Shadow Trades
                    now lives as an inline tab beside Trade History. */}
                <button id="settings-btn" onClick={() => setShowProfileModal(true)} className="text-[10px] font-black uppercase tracking-widest bg-slate-500/10 hover:bg-slate-500/20 text-slate-300 border border-white/5 px-3 py-1.5 rounded-lg transition-colors flex items-center gap-2">
                  <Settings className="w-3 h-3" /> Profile
                </button>
                <button 
                    onClick={toggleTheme} 
                    className="text-[10px] font-black uppercase tracking-widest bg-slate-500/10 hover:bg-slate-500/20 text-slate-300 border border-white/5 px-3 py-1.5 rounded-lg transition-colors flex items-center gap-2"
                    title={theme === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
                >
                    {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
                    {theme === 'dark' ? 'Light' : 'Dark'}
                </button>
                <Link href="/performance" target="_blank" className="text-[10px] font-black uppercase tracking-widest bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 border border-emerald-500/20 px-3 py-1.5 rounded-lg transition-colors flex items-center gap-2">
                  <Activity className="w-3 h-3" /> Performance
                </Link>
                {hasStudioAccess(billingTier) ? (
                  <Link href="/studio" target="_blank" className="text-[10px] font-black uppercase tracking-widest bg-indigo-500/10 hover:bg-indigo-500/20 text-indigo-300 border border-indigo-500/20 px-3 py-1.5 rounded-lg transition-colors flex items-center gap-2">
                    <Code className="w-3 h-3" /> Studio
                  </Link>
                ) : (
                  <Link href="/plans" target="_blank" title="Strategy Studio requires PRO plan" className="text-[10px] font-black uppercase tracking-widest bg-slate-500/10 hover:bg-slate-500/20 text-slate-400 border border-white/5 px-3 py-1.5 rounded-lg transition-colors flex items-center gap-2">
                    <Lock className="w-3 h-3 text-amber-400" /> Studio
                  </Link>
                )}
            </div>
        </div>
        
        <div className="flex items-center gap-2 sm:gap-8">
            <div className="hidden md:flex items-center gap-6">
                <div className="flex flex-col items-end">
                    <span className="text-[8px] text-slate-500 uppercase font-black tracking-widest flex items-center gap-1"><Shield size={8} className="text-emerald-400"/> Live Equity</span>
                    <span className="text-sm font-black font-mono text-white">${portfolio.live?.balance?.toFixed(2) || '0.00'}</span>
                </div>
                <div className="flex flex-col items-end">
                    <span className="text-[8px] text-slate-500 uppercase font-black tracking-widest flex items-center gap-1"><Cpu size={8} className="text-indigo-400"/> Nexus Paper</span>
                    <span className="text-sm font-black font-mono text-slate-300">${portfolio.paper?.balance?.toFixed(2) || '5000.00'}</span>
                </div>
            </div>
            <div className="hidden sm:flex text-[9px] font-bold text-slate-600 uppercase tracking-[0.2em] items-center gap-2 bg-white/5 px-3 py-2 rounded-lg border border-white/5"><Database size={10} /> Sync</div>
            <button onClick={() => setShowMobileMenu(!showMobileMenu)} className="sm:hidden p-2 rounded-lg hover:bg-white/5 transition-colors">
                {showMobileMenu ? <X size={18} /> : <Menu size={18} />}
            </button>
        </div>
      </header>

      {showMobileMenu && (
        <div className="sm:hidden bg-slate-900/50 border-b border-white/5 p-4 space-y-3 z-40 flex flex-col">
          <Link href="/audit" target="_blank" onClick={() => setShowMobileMenu(false)} className="text-[9px] font-black uppercase tracking-widest bg-indigo-500/10 text-indigo-300 border border-indigo-500/20 px-3 py-2 rounded-lg transition-colors flex items-center gap-2 w-full">
            <Shield className="w-3 h-3" /> Audit
          </Link>
          {/* 🟢 PUSH AM11 — mobile /shadow-trades nav link removed (inline tab now) */}
          <button onClick={() => { setShowProfileModal(true); setShowMobileMenu(false); }} className="text-[9px] font-black uppercase tracking-widest bg-slate-500/10 text-slate-300 border border-white/5 px-3 py-2 rounded-lg transition-colors flex items-center gap-2 w-full">
            <Settings className="w-3 h-3" /> Profile
          </button>
          <button 
              onClick={() => { toggleTheme(); setShowMobileMenu(false); }} 
              className="text-[9px] font-black uppercase tracking-widest bg-slate-500/10 text-slate-300 border border-white/5 px-3 py-2 rounded-lg transition-colors flex items-center gap-2 w-full"
              title={theme === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
          >
              {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
              {theme === 'dark' ? 'Light Mode' : 'Dark Mode'}
          </button>
          <Link href="/performance" target="_blank" onClick={() => setShowMobileMenu(false)} className="text-[9px] font-black uppercase tracking-widest bg-emerald-500/10 text-emerald-300 border border-emerald-500/20 px-3 py-2 rounded-lg transition-colors flex items-center gap-2 w-full">
            <Activity className="w-3 h-3" /> Performance
          </Link>
          {hasStudioAccess(billingTier) ? (
            <Link href="/studio" target="_blank" onClick={() => setShowMobileMenu(false)} className="text-[9px] font-black uppercase tracking-widest bg-indigo-500/10 text-indigo-300 border border-indigo-500/20 px-3 py-2 rounded-lg transition-colors flex items-center gap-2 w-full">
              <Code className="w-3 h-3" /> Studio
            </Link>
          ) : (
            <Link href="/plans" target="_blank" onClick={() => setShowMobileMenu(false)} className="text-[9px] font-black uppercase tracking-widest bg-slate-500/10 text-slate-400 border border-white/5 px-3 py-2 rounded-lg transition-colors flex items-center gap-2 w-full">
              <Lock className="w-3 h-3 text-amber-400" /> Studio
            </Link>
          )}
          <div className="border-t border-white/5 pt-3 mt-3">
            <div className="flex flex-col gap-2">
              <div className="flex justify-between">
                <span className="text-[8px] text-slate-500 uppercase font-black tracking-widest">Live:</span>
                <span className="text-[9px] font-black font-mono text-emerald-400">${portfolio.live?.balance?.toFixed(2) || '0.00'}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-[8px] text-slate-500 uppercase font-black tracking-widest">Paper:</span>
                <span className="text-[9px] font-black font-mono text-indigo-400">${portfolio.paper?.balance?.toFixed(2) || '5000.00'}</span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 🔴 NEW COINBASE STYLE TICKER BAR */}
      <div className="max-w-[1800px] w-full mx-auto bg-slate-900/40 border border-white/5 rounded-2xl p-2 px-4 sm:px-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 sm:gap-0 backdrop-blur-md relative z-[60]">
        <div className="w-full sm:w-auto flex flex-col sm:flex-row items-start sm:items-center gap-4 sm:gap-8">
          <div className="relative w-full sm:w-auto">
            <button 
              onClick={() => persistScannerOpen(!showScanner)}
              className="w-full sm:w-auto flex items-center gap-2 sm:gap-3 group px-3 sm:px-4 py-2 rounded-xl hover:bg-white/5 transition-all"
            >
              <div className="flex flex-col items-start w-full">
                <span className="text-[7px] sm:text-[8px] font-black text-indigo-500 uppercase tracking-widest">Market</span>
                <div className="flex items-center gap-2 w-full">
                  <span className="text-base sm:text-lg font-black text-white italic tracking-tighter uppercase truncate">{activeAsset}</span>
                  <ChevronDown size={14} className={`text-slate-500 transition-transform flex-shrink-0 ${showScanner ? 'rotate-180' : ''}`} />
                </div>
              </div>
            </button>

            {showScanner && (
              <div id="market-scanner" className="absolute top-full left-0 mt-2 w-full sm:w-[calc(100vw-32px)] md:w-[520px] md:max-w-[520px] bg-[#020617] border border-white/10 rounded-3xl shadow-2xl z-[70] p-2 overflow-hidden animate-in fade-in slide-in-from-top-2 max-h-[calc(100vh-150px)] scroll-mt-24">
                <div className="flex items-center justify-between p-3 border-b border-white/5">
                   <span className="text-[9px] sm:text-[10px] font-black uppercase text-indigo-400 tracking-widest">Select Asset</span>
                   <button onClick={() => persistScannerOpen(false)} className="text-slate-500 hover:text-white"><X size={14}/></button>
                </div>
                <div className="p-2">
                  <MarketScanner 
                    onSelectAsset={(assetId) => {
                      setActiveAsset(assetId);
                      handleAddAsset(assetId);
                      setScannerAssetId(assetId);
                      // 🟢 AM70 — do NOT close the matrix on select: the contract
                      // info stays visible and the chat/detail updates behind it.
                    }}
                    venue={scannerVenue}
                    onVenueChange={setScannerVenue}
                    selectedAssetId={scannerAssetId}
                    currentAsset={activeAsset}
                    activeStrategies={activeStrategies}
                  />
                </div>
              </div>
            )}
          </div>

          <div className="hidden sm:block h-8 w-[1px] bg-white/5" />

          <div className="flex-1 sm:flex-none flex flex-col">
            <span className="text-[7px] sm:text-[8px] font-black text-emerald-500/60 uppercase tracking-widest">Market Feed</span>
            <div className="flex items-baseline gap-1 sm:gap-2">
              <span className={`text-lg sm:text-xl font-mono font-black tracking-tighter ${livePrice > 0 ? 'text-emerald-400' : 'text-slate-700'}`}>
                ${livePrice > 0 ? livePrice.toLocaleString(undefined, { minimumFractionDigits: 2 }) : '---'}
              </span>
              <span className="text-[8px] sm:text-[9px] font-bold text-slate-500 uppercase">USD</span>
            </div>
          </div>

          <div className="hidden sm:block h-8 w-[1px] bg-white/5" />

          <div className="w-full sm:w-auto flex flex-col sm:flex-row items-start sm:items-center gap-3 sm:gap-6">
             <div className="flex flex-col">
                <span className="text-[7px] sm:text-[8px] font-black text-slate-500 uppercase tracking-widest">CVD</span>
                <span className={`text-xs sm:text-sm font-mono font-bold ${cvd !== 0 ? (cvd > 0 ? 'text-emerald-400' : 'text-red-400') : 'text-slate-500'}`}>
                    {cvd > 0 ? '+' : ''}{cvd.toFixed(0)}
                </span>
             </div>
             <div className="flex flex-col">
                <span className="text-[7px] sm:text-[8px] font-black text-slate-500 uppercase tracking-widest">Score</span>
                <span className="text-xs sm:text-sm font-mono font-bold text-indigo-400">{latestScan?.telemetry?.oracle_score || '--'}</span>
             </div>
             <div className="flex flex-col">
                <span className="text-[7px] sm:text-[8px] font-black text-slate-500 uppercase tracking-widest">Regime</span>
                {latestScan?.telemetry?.macro_regime_oracle && (
                    <span className={`text-[8px] sm:text-[10px] font-black uppercase tracking-widest ${latestScan.telemetry.macro_regime_oracle === 'TREND' ? 'text-emerald-400' : (latestScan.telemetry.macro_regime_oracle === 'CHOP' ? 'text-amber-400' : 'text-slate-500')}`}>
                        {latestScan.telemetry.macro_regime_oracle}
                    </span>
                )}
             </div>
          </div>

          <div className="hidden sm:block h-8 w-[1px] bg-white/5" />

          <div className="w-full sm:w-48 flex flex-col">
              <div className="flex justify-between items-center mb-1">
                  <span className="text-[7px] sm:text-[8px] font-black text-slate-500 uppercase tracking-widest">Liquidity</span>
                  <div className="flex gap-1 sm:gap-2 text-[7px] sm:text-[8px] font-mono">
                      <span className="text-emerald-400">B:{bids.toFixed(0)}</span>
                      <span className="text-red-400">A:{asks.toFixed(0)}</span>
                  </div>
              </div>
              {totalLiquidity > 0 ? (
                  <div className="w-full h-1.5 rounded-full overflow-hidden flex bg-slate-800">
                      <div style={{ width: `${liveBidPercent}%` }} className="h-full bg-emerald-500/80 transition-all duration-500 ease-linear" />
                      <div style={{ width: `${100 - liveBidPercent}%` }} className="h-full bg-red-500/80 transition-all duration-500 ease-linear" />
                  </div>
              ) : <div className="h-1.5 bg-slate-800 rounded-full animate-pulse w-full" />}
          </div>
        </div>

        <div className="flex items-center gap-2 sm:gap-4">
             <div className={`px-3 py-1.5 rounded-lg border flex items-center gap-2 transition-all ${isResonant ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20 animate-pulse shadow-[0_0_15px_-3px_rgba(16,185,129,0.4)]' : (isVeto ? 'bg-red-500/10 text-red-400 border-red-500/20' : 'bg-slate-800/50 text-slate-600 border-white/5')}`}>
                <div className={`h-1.5 w-1.5 rounded-full ${isResonant ? 'bg-emerald-400' : (isVeto ? 'bg-red-400' : 'bg-slate-600')}`} />
                <span className="text-[9px] font-black uppercase tracking-widest">{latestScan?.status || 'IDLE'}</span>
             </div>
        </div>
      </div>

      {/* 🟢 AM74 — ACTIVATION CTA. Shown once the risk profile is complete and the
          tenant has no active strategy yet. Deploys a curated built-in in PAPER
          mode via the canonical /api/deploy-strategy path. */}
      {riskAssessmentComplete && !activeStrategies.some(s => s.is_active) && (
        <div id="deploy-first-strategy" className="max-w-[1800px] w-full mx-auto px-4 sm:px-0 mb-3 scroll-mt-24">
          <DeployFirstStrategyCard
            session={session}
            riskSettings={onboardingRisk}
            onDeployed={() => fetchData()}
          />
        </div>
      )}

      {/* 🟢 AM74 — ask-once agent-guided-tour prompt (Phase 4). Yes mounts the
          Quick Start guide; the answer is remembered so it never nags again. */}
      {riskAssessmentComplete && !tourPromptAnswered && (
        <div className="max-w-[1800px] w-full mx-auto px-4 sm:px-0 mb-3">
          <div className="rounded-2xl border border-white/10 bg-white/[0.02] p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
            <p className="text-xs text-slate-300">Want the agent to walk you through everything step by step?</p>
            <div className="flex gap-2 shrink-0">
              <button
                onClick={() => answerTourPrompt(true)}
                className="text-[10px] font-black uppercase tracking-widest bg-indigo-600 hover:bg-indigo-500 text-white px-3 py-2 rounded-lg transition-colors"
              >
                Yes, show me
              </button>
              <button
                onClick={() => answerTourPrompt(false)}
                className="text-[10px] font-black uppercase tracking-widest bg-slate-800 hover:bg-slate-700 text-slate-300 px-3 py-2 rounded-lg transition-colors"
              >
                No thanks
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 🟢 AM74 — ONBOARDING NEXT-STEP WIDGET. Shows the first incomplete step
          with a one-click action; disappears when every step is complete. */}
      {onboardingNextStep && (
        <div className="max-w-[1800px] w-full mx-auto px-4 sm:px-0 mb-3">
          <div className="rounded-2xl border border-indigo-500/20 bg-indigo-500/5 p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
            <div>
              <p className="text-[10px] font-black uppercase tracking-widest text-indigo-400">Next step</p>
              <p className="text-xs text-slate-300">{onboardingNextStep.label}</p>
            </div>
            <div className="flex gap-2 shrink-0">
              {onboardingNextStep.action === 'deploy' && (
                <button
                  onClick={() => document.getElementById('deploy-first-strategy')?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
                  className="text-[10px] font-black uppercase tracking-widest bg-indigo-600 hover:bg-indigo-500 text-white px-3 py-2 rounded-lg transition-colors"
                >
                  Deploy a strategy
                </button>
              )}
              {onboardingNextStep.action === 'discord' && process.env.NEXT_PUBLIC_DISCORD_INVITE_URL && (
                <button
                  onClick={() => window.open(process.env.NEXT_PUBLIC_DISCORD_INVITE_URL, '_blank')}
                  className="text-[10px] font-black uppercase tracking-widest bg-indigo-600 hover:bg-indigo-500 text-white px-3 py-2 rounded-lg transition-colors"
                >
                  Join our Discord
                </button>
              )}
              {(onboardingNextStep.action === 'notifications' || onboardingNextStep.action === 'risk' || onboardingNextStep.action === 'terms') && (
                <button
                  onClick={() => {
                    if (onboardingNextStep.action === 'risk') {
                      setMessages(prev => [...prev, { role: 'user', content: 'Help me finish my risk profile.', id: Date.now().toString() }]);
                    }
                    document.getElementById('nexus-chat')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                  }}
                  className="text-[10px] font-black uppercase tracking-widest bg-indigo-600 hover:bg-indigo-500 text-white px-3 py-2 rounded-lg transition-colors"
                >
                  {onboardingNextStep.action === 'risk' ? 'Ask the agent' : 'Open settings'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 🟢 AM74 — RULE-BASED NUDGE TOAST (no LLM). Dismissible; seeds the chat
          walkthrough when clicked. */}
      {onboardingNudge && !nudgeDismissed && (
        <div className="max-w-[1800px] w-full mx-auto px-4 sm:px-0 mb-3">
          <div className="rounded-2xl border border-amber-500/30 bg-amber-500/5 p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
            <p className="text-xs text-amber-200">{onboardingNudge.message}</p>
            <div className="flex gap-2 shrink-0">
              <button
                onClick={() => {
                  setMessages(prev => [...prev, { role: 'user', content: 'Walk me through it step by step.', id: Date.now().toString() }]);
                  document.getElementById('nexus-chat')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                }}
                className="text-[10px] font-black uppercase tracking-widest bg-amber-600 hover:bg-amber-500 text-white px-3 py-2 rounded-lg transition-colors"
              >
                Walk me through it
              </button>
              <button
                onClick={() => setNudgeDismissed(true)}
                className="text-[10px] font-black uppercase tracking-widest bg-slate-800 hover:bg-slate-700 text-slate-300 px-3 py-2 rounded-lg transition-colors"
              >
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}

      <main className="max-w-[1800px] w-full mx-auto grid grid-cols-1 lg:grid-cols-12 lg:items-start gap-3 sm:gap-4 md:gap-6 grow px-4 sm:px-0">
        
        <div className="lg:col-span-8 flex flex-col gap-3 sm:gap-4 md:gap-6 min-h-0 h-auto lg:h-[calc(100vh-180px)]">
          
          <div id="chart-panel" className={
              isChartMaximized
                ? "fixed inset-4 z-[100] bg-[#020617] border border-indigo-500/50 rounded-3xl p-6 shadow-2xl flex flex-col transition-all"
                : `dark:bg-slate-900/50 bg-white/90 border dark:border-white/10 border-slate-200 rounded-2xl sm:rounded-[2.5rem] overflow-hidden ${isChartExpanded ? 'min-h-[70vh]' : 'min-h-[300px]'} flex-grow relative shadow-2xl flex flex-col transition-all`
            }>

            {/* Position preview cards. Pushed below the toolbar header (top-20)
                and pointer-events-none so they never cover chart markers near the
                top of the candle area. */}
            <div className="hidden sm:flex absolute top-20 right-4 z-10 flex-col gap-2 max-w-[280px] pointer-events-none">
               {openPositions.slice(0, 3).map((log, i) => {
                 const displayPnl = log.execution_mode.includes('LIVE') ? log.pnl : 
                 ((log.side === 'BUY' || log.side === 'LONG') ? (livePrice - log.entry_price) * (log.qty || 1) : (log.entry_price - livePrice) * (log.qty || 1));
                 return (
                  <div key={i} className="bg-black/70 backdrop-blur-md border border-white/10 p-2 px-3 rounded-xl text-[9px] font-mono flex items-center justify-between gap-4 pointer-events-auto shadow-lg">
                     <div className="flex flex-col gap-0.5">
                       <div className="flex items-center gap-2">
                         <span className={log.side === 'BUY' || log.side === 'LONG' ? 'text-emerald-400 animate-pulse' : 'text-amber-400 animate-pulse'}>●</span>
                         <span className="text-slate-300 uppercase font-bold">{log.side} {log.qty ? `(${log.qty.toLocaleString()})` : ''} @ {log.entry_price}</span>
                       </div>
                       <div className="flex items-center gap-3">
                         <span className="text-[7px] text-slate-500 font-black tracking-widest uppercase pl-3">{log.strategy_id}</span>
                       </div>
                     </div>
                     {livePrice > 0 && (
                         <span className={`font-black ${displayPnl >= 0 ? 'text-cyan-400' : 'text-amber-400'}`}>
                             {displayPnl >= 0 ? '+' : ''}{displayPnl?.toFixed(4)}
                         </span>
                     )}
                  </div>
                 )
               })}
            </div>

            <div className="px-6 py-3 flex items-center justify-between border-b dark:border-white/5 border-slate-200 dark:bg-black/20 bg-slate-100 backdrop-blur-md rounded-t-[2rem] relative z-50">
              <div className="flex items-center gap-4">
                <div className="flex dark:bg-black/40 bg-slate-200 p-1 rounded-xl border dark:border-white/5 border-slate-300 gap-1">
                  {['1m', '5m', '15m', '1h', '6h', '1d'].map(tf => (
                    <button 
                      key={tf} 
                      onClick={() => setChartTimeframe(tf)}
                      className={`px-3 py-1 rounded-lg text-[9px] font-black uppercase transition-all ${chartTimeframe === tf ? 'bg-indigo-600 text-white shadow-lg shadow-indigo-500/20' : 'dark:text-slate-500 text-slate-600 hover:text-slate-300'}`}
                    >
                      {tf}
                    </button>
                  ))}
                </div>
                <button
                  onClick={() => setShowMarkers(prev => !prev)}
                  className={`px-3 py-1 rounded-lg text-[9px] font-black uppercase transition-all ${showMarkers ? 'bg-emerald-600/30 text-emerald-400 border border-emerald-500/30' : 'dark:bg-slate-800/50 bg-slate-200 dark:text-slate-500 text-slate-600 border dark:border-white/5 border-slate-300'}`}
                  title="Toggle trade markers on chart"
                >
                  {showMarkers ? '🔖 ON' : '🔖 OFF'}
                </button>
                <button
                  onClick={() => setShowPriceLines(prev => !prev)}
                  className={`px-3 py-1 rounded-lg text-[9px] font-black uppercase transition-all ${showPriceLines ? 'bg-amber-600/30 text-amber-400 border border-amber-500/30' : 'dark:bg-slate-800/50 bg-slate-200 dark:text-slate-500 text-slate-600 border dark:border-white/5 border-slate-300'}`}
                  title="Toggle TP/SL price lines on chart"
                >
                  {showPriceLines ? '📊 TP/SL' : '📊 OFF'}
                </button>
                {/* 🛡️ AH1 — shadow-portfolio marker toggle. Fetches last 30d of
                    shadow_portfolio on activation AND on chart-data rebuild
                    (AK1 refetch effect), so new vetos appear without re-toggling. */}
                <button
                  onClick={() => setShowShadow(prev => !prev)}
                  className={`px-3 py-1 rounded-lg text-[9px] font-black uppercase transition-all ${showShadow ? 'bg-rose-600/30 text-rose-400 border border-rose-500/30' : 'dark:bg-slate-800/50 bg-slate-200 dark:text-slate-500 text-slate-600 border dark:border-white/5 border-slate-300'}`}
                  title="Toggle shadow-portfolio veto markers on chart"
                >
                  {showShadow ? '🛡️ SHADOW' : '🛡️ OFF'}
                </button>
                {/* Drawing tools + Coinglass indicator picker. Always available
                    alongside the timeframe / markers / TP-SL controls so users
                    can add indicators and tools without expanding the chart
                    first. Pane indicators stay disabled in the compact view
                    (handled inside ChartToolbar via isChartExpanded). */}
                <ChartToolbar
                  drawingTool={drawingTool}
                  setDrawingTool={setDrawingTool}
                  drawColor={drawColor}
                  setDrawColor={setDrawColor}
                  onUndo={() => setDrawings(prev => prev.slice(0, -1))}
                  onClearDrawings={() => setDrawings([])}
                  selectedIndicators={selectedCoinglassIndicators}
                  toggleIndicator={(item) => {
                    setSelectedCoinglassIndicators(prev =>
                      prev.some(p => p.id === item.id)
                        ? prev.filter(p => p.id !== item.id)
                        : [...prev, item]
                    );
                  }}
                  isChartExpanded={isChartExpanded || isChartMaximized}
                />
              </div>

              {/* Expand / Maximize controls live INSIDE the toolbar header (right
                  side) so they're always visible and never overlap the chart's
                  marker layer or the indicator menu. */}
              <div className="flex items-center gap-1.5 flex-shrink-0">
                <button
                  onClick={() => setIsChartExpanded(v => !v)}
                  title={isChartExpanded ? 'Collapse chart' : 'Expand chart down'}
                  className="dark:bg-black/40 bg-white/80 hover:bg-indigo-500/20 dark:text-slate-400 text-slate-600 hover:text-indigo-300 dark:border-white/10 border-slate-200 hover:border-indigo-500/50 p-1.5 sm:p-2 rounded-lg transition-colors"
                >
                  {isChartExpanded ? <ChevronUp size={14}/> : <ChevronDown size={14}/>}
                </button>
                <button
                  onClick={() => setIsChartMaximized(!isChartMaximized)}
                  title={isChartMaximized ? 'Exit fullscreen' : 'Maximize chart'}
                  className="dark:bg-black/40 bg-white/80 hover:bg-indigo-500/20 dark:text-slate-400 text-slate-600 hover:text-indigo-300 dark:border-white/10 border-slate-200 hover:border-indigo-500/50 p-1.5 sm:p-2 rounded-lg transition-colors"
                >
                  {isChartMaximized ? <Minimize2 size={14}/> : <Maximize2 size={14}/>}
                </button>
              </div>
            </div>

            <div className="flex-grow w-full relative mt-0 mb-4 px-2 min-h-[300px]">
                <div
                  ref={chartContainerRef}
                  className="absolute inset-0"
                />
                {noChartData && (
                  <div className="absolute inset-0 flex items-center justify-center pointer-events-none z-10">
                    <span className="text-xs font-mono text-slate-500">No chart data for {activeAsset}</span>
                  </div>
                )}
                {/* Liquidation HEATMAP + Large Limit Orders — price-band heat gradient behind the
                    candles (legend.coinglass.com style). */}
                <CoinglassHeatmap
                  chartRef={chartRef}
                  seriesRef={seriesRef}
                  containerRef={chartContainerRef}
                  asset={normalizeAssetSymbol(activeAsset)}
                  activeLiquidation={selectedCoinglassIndicators.some(i => i.id === 'liquidation_map')}
                  activeWalls={selectedCoinglassIndicators.some(i => i.id === 'large_limit_orders')}
                  token={session?.access_token}
                  timeframe={chartTimeframe}
                />
                {/* Mount the Coinglass overlay engine — paints price-line levels
                    onto the chart series. Pass the NORMALIZED base ticker (e.g. BTC) so the
                    Coinglass API never receives a perpetual/dated-future product. */}
                <CoinglassOverlayLines
                  seriesRef={seriesRef}
                  asset={normalizeAssetSymbol(activeAsset)}
                  // liquidation_map and large_limit_orders are rendered on the canvas above
                  indicators={selectedCoinglassIndicators.filter(i => i.kind === 'overlay' && i.id !== 'liquidation_map' && i.id !== 'large_limit_orders')}
                  token={session?.access_token}
                />
                {/* Grid-anchored drawing engine: trend lines, rays, rectangles,
                    fibs, freehand, vertical/horizontal lines + text. Every shape
                    is stored as time/price anchors so it stays glued to candles
                    on pan/zoom. */}
                <ChartDrawingLayer
                  chartRef={chartRef}
                  seriesRef={seriesRef}
                  containerRef={chartContainerRef}
                  drawingTool={drawingTool}
                  drawColor={drawColor}
                  drawings={drawings}
                  version={drawingsVersion}
                  onCommitDrawing={(d) => {
                    setDrawings(prev => [...prev, d]);
                    // One-shot tools deselect after placing; continuous tools
                    // (brush) stay active for repeated strokes.
                    if (d.type !== 'brush') setDrawingTool(null);
                  }}
                  onDeleteDrawing={(id) => setDrawings(prev => prev.filter(x => x.id !== id))}
                />
            </div>

            {/* Stacked Coinglass indicator panes. Hidden on mobile when the chart
                isn't expanded — overlays stay visible regardless (they live inside
                the chart container above). */}
            {selectedCoinglassIndicators.filter(i => i.kind === 'pane').length > 0 && (isChartExpanded || isChartMaximized) && (
              <div className="hidden md:block px-3 pb-3">
                <CoinglassPanes
                  chartRef={chartRef}
                  asset={normalizeAssetSymbol(activeAsset)}
                  indicators={selectedCoinglassIndicators.filter(i => i.kind === 'pane')}
                  token={session?.access_token}
                  timeframe={chartTimeframe}
                />
              </div>
            )}
            {/* Inline mobile rendering for panes is intentionally suppressed when
                the chart is collapsed (per design: avoid bloat). Overlays still
                render because they're already part of the chart series above. */}
          </div>

          <div id="trade-ledger" className="flex flex-col flex-grow min-h-[60vh] sm:min-h-0 overflow-hidden max-h-none sm:max-h-[80%] md:max-h-[50%] border dark:border-white/5 border-slate-200 rounded-2xl sm:rounded-[2rem] dark:bg-slate-900/30 bg-slate-100 pb-2">
            <div className="flex items-center gap-6 px-6 pt-5 border-b dark:border-white/5 border-slate-200 dark:bg-slate-950/80 bg-white sticky top-0 z-20 overflow-x-auto whitespace-nowrap [&::-webkit-scrollbar]:hidden [-ms-overflow-style:none] [scrollbar-width:none]">
               <button 
                  onClick={() => setActiveTab('OPEN_ORDERS')} 
                  className={`pb-3 text-[9px] sm:text-[10px] font-black uppercase tracking-widest transition-colors ${activeTab === 'OPEN_ORDERS' ? 'text-indigo-400 border-b-2 border-indigo-400' : 'text-slate-500 hover:text-slate-300'}`}
               >
                  Open Orders {openOrders.length > 0 && <span className="ml-1 bg-indigo-500/20 text-indigo-300 px-1.5 py-0.5 rounded-full text-[8px]">{openOrders.length}</span>}
               </button>
               <button 
                  onClick={() => setActiveTab('POSITIONS')} 
                  className={`pb-3 text-[9px] sm:text-[10px] font-black uppercase tracking-widest transition-colors ${activeTab === 'POSITIONS' ? 'text-indigo-400 border-b-2 border-indigo-400' : 'text-slate-500 hover:text-slate-300'}`}
               >
                  Positions {openPositions.length > 0 && <span className="ml-1 bg-indigo-500/20 text-indigo-300 px-1.5 py-0.5 rounded-full text-[8px]">{openPositions.length}</span>}
               </button>
               <button 
                  onClick={() => setActiveTab('TRADE_HISTORY')} 
                  className={`pb-3 text-[9px] sm:text-[10px] font-black uppercase tracking-widest transition-colors ${activeTab === 'TRADE_HISTORY' ? 'text-indigo-400 border-b-2 border-indigo-400' : 'text-slate-500 hover:text-slate-300'}`}
               >
                  Trade History
               </button>
               {/* 🟢 PUSH AM11 — Shadow Trades inline tab (replaces /shadow-trades page nav) */}
               <button 
                  onClick={() => setActiveTab('SHADOW_TRADES')} 
                  className={`pb-3 text-[9px] sm:text-[10px] font-black uppercase tracking-widest transition-colors ${activeTab === 'SHADOW_TRADES' ? 'text-purple-400 border-b-2 border-purple-400' : 'text-slate-500 hover:text-slate-300'}`}
               >
                  Shadow Trades {shadowTrades.filter(t => t.status === 'OPEN').length > 0 && <span className="ml-1 bg-purple-500/20 text-purple-300 px-1.5 py-0.5 rounded-full text-[8px]">{shadowTrades.filter(t => t.status === 'OPEN').length}</span>}
               </button>
            </div>

            {/* Log Filters */}
            <div className="flex items-center gap-4 px-6 py-3 border-b border-white/5 bg-slate-950/40 flex-wrap">
              <div className="flex items-center gap-2">
                <label className="text-[9px] font-black text-slate-500 uppercase tracking-widest">Strategy:</label>
                <select 
                  value={logStrategyFilter}
                  onChange={(e) => setLogStrategyFilter(e.target.value)}
                  className="bg-slate-800/50 border border-white/10 rounded-lg px-2 py-1 text-[9px] font-bold text-slate-300 outline-none focus:ring-1 focus:ring-indigo-500/50"
                >
                  <option value="ALL">All</option>
                  {[...new Set(baseDisplayLogs.map(log => log.strategy_id).filter(Boolean))].map(strat => (
                    <option key={strat} value={strat}>{strat}</option>
                  ))}
                </select>
              </div>

              <div className="flex items-center gap-2">
                <label className="text-[9px] font-black text-slate-500 uppercase tracking-widest">Status:</label>
                <select 
                  value={logStatusFilter}
                  onChange={(e) => setLogStatusFilter(e.target.value)}
                  className="bg-slate-800/50 border border-white/10 rounded-lg px-2 py-1 text-[9px] font-bold text-slate-300 outline-none focus:ring-1 focus:ring-indigo-500/50"
                >
                  <option value="ALL">All</option>
                  {(activeTab === 'TRADE_HISTORY' || activeTab === 'SHADOW_TRADES') && (
                    <>
                      <option value="WINNER">Winner (P&L +)</option>
                      <option value="LOSER">Loser (P&L -)</option>
                    </>
                  )}
                  {activeTab === 'TRADE_HISTORY' && (
                    <option value="SHADOW">Shadow (Veto)</option>
                  )}
                  {activeTab === 'POSITIONS' && (
                    <option value="ACTIVE">Active</option>
                  )}
                  {activeTab === 'OPEN_ORDERS' && (
                    <option value="PENDING">Pending</option>
                  )}
                </select>
              </div>
            </div>

            <div className="overflow-y-auto overflow-x-auto custom-scrollbar flex-grow min-h-[50vh] sm:min-h-[200px] max-h-[60vh] sm:max-h-[calc(100vh-300px)] resize-y">
              {displayLogs.length === 0 ? (
                <div className="flex flex-col items-center justify-center h-full text-slate-500 py-12 min-h-[200px]">
                  <Layers size={24} className="mb-2 opacity-50" />
                  <p className="text-[11px] font-bold uppercase tracking-widest">No data available</p>
                </div>
              ) : (
                <table className="w-full min-w-max text-left">
                  <thead className="dark:bg-slate-950/40 bg-slate-100 text-[8px] sm:text-[9px] font-black dark:text-slate-600 text-slate-700 uppercase tracking-widest sticky top-0 backdrop-blur-md z-10">
                    <tr>
                      <th className="px-1.5 sm:px-2 py-1.5 sm:py-2 whitespace-nowrap min-w-[60px] sm:min-w-[70px]">Date</th>
                      <th className="px-1.5 sm:px-2 py-1.5 sm:py-2 whitespace-nowrap min-w-[80px] sm:min-w-[100px] text-center">Context</th>
                      <th className="px-1.5 sm:px-2 py-1.5 sm:py-2 whitespace-nowrap min-w-[50px] sm:min-w-[60px] text-center">Vector</th>
                      <th className="px-1.5 sm:px-2 py-1.5 sm:py-2 whitespace-nowrap min-w-[60px] sm:min-w-[80px] text-center">Entry</th>
                      <th className="px-1.5 sm:px-2 py-1.5 sm:py-2 whitespace-nowrap min-w-[70px] sm:min-w-[80px] text-center">Targets</th>
                      <th className="px-1.5 sm:px-2 py-1.5 sm:py-2 whitespace-nowrap min-w-[60px] sm:min-w-[70px]">Status</th>
                      <th className="px-1.5 sm:px-2 py-1.5 sm:py-2 whitespace-nowrap min-w-[60px] sm:min-w-[70px] text-right">PnL</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/5 font-mono text-[8px] sm:text-xs text-slate-400">
                    {displayLogs.map((log, i) => {
                      const isShadow = log.execution_mode === 'SHADOW';
                      // 🟢 PUSH AM11 — sim-only shadow book rows (kind: 'SHADOW').
                      // Distinct from trade_logs veto rows (execution_mode === 'SHADOW').
                      const isShadowTrade = log.kind === 'SHADOW';
                      const isReversal = log.reason && log.reason.includes('[REVERSAL');
                      const isTripwire = log.reason && log.reason.includes('[TRIPWIRE');
                      
                      let pnlDisplay = '--';
                      if (isShadow) {
                          pnlDisplay = <span className="text-slate-600">VETO</span>;
                      } else if (log.exit_price != null) {
                          pnlDisplay = <span className={log.pnl >= 0 ? 'text-emerald-400' : 'text-red-400'}>{log.pnl >= 0 ? '+' : ''}${log.pnl?.toFixed(4)}</span>;
                      } else if (log.execution_mode === 'LIVE (EXCHANGE)') {
                          pnlDisplay = <span className={log.pnl >= 0 ? 'text-cyan-400 animate-pulse' : 'text-amber-400 animate-pulse'}>{log.pnl >= 0 ? '+' : ''}${log.pnl?.toFixed(4)} (U)</span>;
                      } else if (livePrice > 0 && activeTab === 'POSITIONS') {
                          const paperPnl = (log.side === 'BUY' ? livePrice - log.entry_price : log.entry_price - livePrice) * (log.qty || 1);
                          pnlDisplay = <span className={`animate-pulse ${paperPnl >= 0 ? 'text-cyan-400' : 'text-amber-400'}`}>${paperPnl.toFixed(4)} (U)</span>;
                      }
                      
                      const timestamp = log.created_at || log.exit_time || log.closed_at || log.opened_at;
                      // Show DATE + TIME on two lines so users can see when a
                      // trade happened, not just what time of day. Compact format
                      // keeps the cell from blowing up on mobile.
                      const d = timestamp ? new Date(timestamp) : null;
                      const formattedDate = d ? d.toLocaleDateString([], { month: '2-digit', day: '2-digit', year: '2-digit' }) : '';
                      const formattedTime = d ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';

                      return (
                      <tr key={i} className={`hover:bg-white/[0.02] transition-colors ${isShadow ? 'opacity-50' : ''}`}>
                        <td className="responsive-table-cell date text-[8px] sm:text-[9px] text-slate-500 px-1.5 sm:px-2 py-1 sm:py-1.5 whitespace-nowrap">
                            <div className="flex flex-col leading-tight">
                              <span className="text-[8px] sm:text-[10px] font-bold text-slate-300">{formattedDate}</span>
                              <span className="text-[7px] sm:text-[9px] font-mono text-slate-500">{formattedTime}</span>
                            </div>
                        </td>
                        <td className="responsive-table-cell context text-center px-1.5 sm:px-2 py-1 sm:py-1.5">
                            <div className="flex flex-col items-center gap-0.5">
                                <span className="text-[7px] sm:text-[8px] font-black uppercase px-1.5 sm:px-2 py-0.5 rounded border bg-indigo-500/5 text-indigo-300/80 border-indigo-500/10">
                                  {log.strategy_id ?? ''}
                                </span>
                                {isShadowTrade && <span className="text-[6px] sm:text-[7px] bg-purple-500/20 text-purple-300 px-1 rounded uppercase tracking-widest">SHADOW</span>}
                                {isShadow && <span className="text-[6px] sm:text-[7px] bg-red-500/20 text-red-300 px-1 rounded uppercase tracking-widest">VETO</span>}
                                {isReversal && !isShadow && <span className="text-[6px] sm:text-[7px] bg-purple-500/20 text-purple-300 px-1 rounded uppercase tracking-widest">REV</span>}
                                {isTripwire && !isShadow && <span className="text-[6px] sm:text-[7px] bg-amber-500/20 text-amber-300 px-1 rounded uppercase tracking-widest">TRIP</span>}
                            </div>
                        </td>
                        <td className="responsive-table-cell vector text-center px-1.5 sm:px-2 py-1 sm:py-1.5">
                            <span className={`px-1.5 sm:px-2 py-0.5 rounded-full text-[7px] sm:text-[9px] font-black whitespace-nowrap ${isShadow ? 'bg-slate-800 text-slate-500' : (log.side === 'BUY' || log.side === 'LONG' ? 'bg-emerald-500/10 text-emerald-400' : 'bg-red-500/10 text-red-400')}`}>
                                {log.side} {log.qty > 0 ? `(${log.qty})` : ''}
                            </span>
                        </td>
                        <td className="responsive-table-cell entry text-[8px] sm:text-[10px] text-slate-300 text-center px-1.5 sm:px-2 py-1 sm:py-1.5">
                            {log.entry_price ? `$${log.entry_price.toFixed(2)}` : '---'}
                        </td>
                        <td className="responsive-table-cell targets text-center px-1.5 sm:px-2 py-1 sm:py-1.5">
                            {isShadow ? <span className="text-slate-700 italic text-[7px] sm:text-[9px]">Rejected</span> : 
                             (log.tp_price || log.sl_price ? (
                                <div className="flex flex-col text-[7px] sm:text-[8px] tracking-tighter uppercase">
                                    <span className="text-emerald-500/60">TP: ${log.tp_price ? log.tp_price.toFixed(2) : '---'}</span>
                                    <span className="text-red-500/60">SL: ${log.sl_price ? log.sl_price.toFixed(2) : '---'}</span>
                                </div>
                            ) : <span className="text-slate-700 italic text-[7px] sm:text-[9px]">Dynamic</span>)}
                        </td>
                        <td className="responsive-table-cell status text-center px-1.5 sm:px-2 py-1 sm:py-1.5">
                            {isShadow ? <span className="text-[8px] sm:text-[9px] text-red-400 font-bold">VETOED</span> :
                            isShadowTrade ? (log.exit_price != null ? <span className="text-[8px] sm:text-[10px] text-slate-400">${log.exit_price.toFixed(2)}</span> : <span className="text-purple-400 animate-pulse font-black text-[8px] sm:text-[9px]">OPEN</span>) :
                            (log.exit_price != null ? <span className="text-[8px] sm:text-[10px] text-slate-400">${log.exit_price.toFixed(2)}</span> : 
                             <><span className="text-indigo-400 animate-pulse font-black text-[8px] sm:text-[9px]">{log.execution_mode.includes('PENDING') ? 'PENDING' : 'ACTIVE'}</span> 
                             <button onClick={() => log.execution_mode.includes('PENDING') ? handleCancelOrder(log) : handleClosePosition(log)} className="ml-1 sm:ml-2 bg-red-500/10 text-red-400 border border-red-500/30 px-1 sm:px-2 py-0.5 rounded text-[7px] sm:text-[8px] font-black">X</button></>)}
                        </td>
                        <td className="responsive-table-cell pnl text-right font-black text-[8px] sm:text-[10px] px-1.5 sm:px-2 py-1 sm:py-1.5">{pnlDisplay}</td>
                      </tr>
                    )})}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>

                <div className="lg:col-span-4 flex flex-col gap-4 sm:gap-5 h-auto overflow-visible mt-4 lg:mt-0 pt-4 lg:pt-0 border-t lg:border-t-0 dark:border-white/10 border-slate-200 pb-10">
          <StrategyGroupsPanel
            activeStrategies={activeStrategies}
            activeAsset={activeAsset}
            sessionToken={session?.access_token}
            onRefreshData={fetchData}
            onShowAsset={(assetId) => {
              const vk = venueFromAssetId(assetId);
              if (vk) setScannerVenue(vk);
              setScannerAssetId(assetId);
              handleAddAsset(assetId); // pins into top asset bar AND sets activeAsset
            }}
          />

          <div id="strategy-matrix" className="dark:bg-slate-900/50 bg-white/90 border dark:border-white/10 border-slate-200 rounded-2xl sm:rounded-[2.5rem] p-4 sm:p-6 shadow-2xl flex-shrink-0">
            {/* 🛠️ UNFIXED: removed `flex-shrink-0` so on mobile the active-matrix
                card can properly resize + its content stays visible when the full
                column has overflow-hidden. Maintains minimum height to prevent
                extreme shrinking, but allows it to be pushed up gracefully when
                the trade-ledger below is taller than its available space. */}
            <h3 className="text-[10px] font-black uppercase dark:text-slate-500 text-slate-600 mb-4 flex items-center justify-between">
              <span>Active Matrix</span>
              <span className="flex items-center gap-1.5">
                {(() => {
                  const vk = venueFromAssetId(activeAsset);
                  if (!vk) return null;
                  return (
                    <span
                      className="text-[8px] font-black uppercase tracking-widest px-1.5 py-0.5 rounded"
                      style={{ color: VENUE_META[vk].accent, background: `color-mix(in srgb, ${VENUE_META[vk].accent} 16%, transparent)` }}
                    >
                      {VENUE_META[vk].label}
                    </span>
                  );
                })()}
                <span className="text-[9px] bg-indigo-500/20 text-indigo-300 px-2 py-0.5 rounded-full font-mono uppercase">
                  {activeAsset}
                </span>
              </span>
            </h3>
            
            {currentAssetStrategies.length === 0 ? (
                <div className="text-center py-8 text-slate-600 text-[10px] uppercase font-bold border border-dashed border-white/5 rounded-2xl">No Strategies Active</div>
            ) : (() => {
                const strat = currentAssetStrategies[currentStrategyIndex % currentAssetStrategies.length];
                if (!strat) return null;
                
                const stratLogs = tradeLogs.filter(l => (l.strategy_id === strat.strategy || l.strategy_id === strat.id) && l.execution_mode !== 'SHADOW' && (l.exit_price != null));
                const totalPnL = stratLogs.reduce((sum, l) => sum + (l.pnl || 0), 0);
                
                // Win Rate Calculation: (Winning Trades / Total Trades) * 100
                const winRate = stratLogs.length > 0 
                  ? ((stratLogs.filter(l => l.pnl > 0).length / stratLogs.length) * 100).toFixed(1)
                  : "0.0";

                // Description from metadata (fallback if not loaded yet)
                const meta = strategyMetadata.find(m => m.id === strat.strategy);
                const description = meta?.description || "Strategic execution layer focused on volatility and volume nodes.";
                // Push F: effective veto cooldown shown on the card (override or TF-scaled default).
                const effectiveVetoCooldown = computeEffectiveVetoCooldown(strat.parameters);

                return (
                  <div className="relative group" {...swipeHandlers}>
                    <div className="p-4 rounded-3xl border dark:bg-black/40 bg-white border dark:border-white/10 border-slate-200 text-left transition-all relative overflow-hidden flex flex-col gap-4">
                      <div className={`absolute top-0 left-0 w-full h-1 transition-colors ${strat.is_active ? 'bg-emerald-500 shadow-[0_0_10px_rgba(16,185,129,0.5)]' : 'bg-slate-700'}`} />
                      
                      <div className="flex justify-between items-start">
                          <div className="flex flex-col">
                            <span className={`text-[13px] font-black tracking-tighter ${strat.is_active ? 'dark:text-white text-slate-900' : 'text-slate-500'}`}>
                              {strat.strategy || ''}
                            </span>
                            <div className="flex items-center gap-2 mt-0.5">
                              <span className="text-[9px] text-slate-500 font-bold uppercase tracking-widest">
                                {strat.execution_mode || 'PAPER'} MODE
                              </span>
                              {strat.billing_paused && (
                                <span className="text-[8px] bg-amber-500/20 text-amber-300 border border-amber-500/30 px-1.5 py-0.5 rounded font-black uppercase tracking-wider">
                                  ⏸ Billing paused
                                </span>
                              )}
                              {strat.parameters?.router_managed && (
                                <span className="text-[8px] bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 px-1.5 py-0.5 rounded font-black uppercase tracking-wider">
                                  ROUTER GROUP
                                </span>
                              )}
                            </div>
                          </div>
                          
                          <div className="flex gap-2">
                            <button
                              onClick={(e) => { e.stopPropagation(); openStrategyEditor(strat); }}
                              className="p-2 rounded-xl border transition-colors bg-indigo-500/10 border-indigo-500/20 text-indigo-400 hover:bg-indigo-500/20"
                              title="Edit Parameters"
                            >
                              <Settings size={14} />
                            </button>
                            
                            <button 
                                onClick={(e) => { e.stopPropagation(); handleToggleStrategy(strat.id, strat.is_active); }}
                                className={`px-2 py-2 rounded-xl border transition-colors flex items-center gap-1 text-[9px] font-black ${strat.is_active ? 'bg-emerald-500/20 border-emerald-500/30 text-emerald-400 hover:bg-emerald-500/30' : 'bg-slate-800 border-white/5 text-slate-300 hover:bg-slate-700'}`}
                                title={strat.is_active ? (strat.parameters?.router_managed ? 'Router group is ON — click to pause the whole group' : 'Pause Strategy') : (strat.parameters?.router_managed ? 'Router group is OFF — click to start the group' : 'Activate Strategy')}
                            >
                                <Power size={14} /> <span>{strat.is_active ? 'ON' : 'OFF'}</span>
                            </button>
                          </div>
                      </div>

                      <p className="text-[10px] text-slate-400 leading-relaxed italic line-clamp-3">
                        &quot;{description}&quot;
                      </p>

                      {/* 🟢 AM74 — silent-strategy liveness. When the strategy is
                          active but the newest scan is stale, say so plainly. */}
                      {strat.is_active && lastScanAgeLabel && (
                        <p className="text-[9px] font-mono text-slate-500">
                          Waiting for signal — last scanned {lastScanAgeLabel}
                        </p>
                      )}

                      {/* 🟢 AM70 — GRANULAR STRIP: venue + full asset id + deployed
                          config, in the AM64 Instrument Card facts-grid language so the
                          card and the matrix read as one system. Venue-native facts are
                          honest-absent ('—') when the venue does not publish them. */}
                      {(() => {
                        const vk = venueFromAssetId(strat.asset);
                        const meta = vk ? VENUE_META[vk] : null;
                        const facts = activeAssetFacts;
                        const lv = parseInt(strat.parameters?.leverage, 10);
                        const levLabel = (Number.isFinite(lv) && lv > 1) ? `${lv}×` : CASH_CHIP_LABEL;
                        return (
                          <div className="rounded-xl border border-white/5 bg-white/[0.02] px-3 py-2 space-y-1.5">
                            <div className="flex items-center justify-between">
                              <span className="text-[8px] font-black text-slate-500 uppercase tracking-widest">Venue</span>
                              <span className="flex items-center gap-1.5">
                                {meta && <span className="w-1.5 h-1.5 rounded-full" style={{ background: meta.accent }} />}
                                <span className="text-[9px] font-mono font-black" style={{ color: meta?.accent || '#94A3B8' }}>
                                  {meta?.label || 'Unknown venue'}
                                </span>
                              </span>
                            </div>
                            <div className="flex items-center justify-between">
                              <span className="text-[8px] font-black text-slate-500 uppercase tracking-widest">Asset</span>
                              <span className="text-[9px] font-mono font-black text-slate-300">{strat.asset}</span>
                            </div>
                            <div className="flex items-center justify-between">
                              <span className="text-[8px] font-black text-slate-500 uppercase tracking-widest">Qty</span>
                              <span className="text-[9px] font-mono font-black text-slate-300">{strat.parameters?.qty ?? '—'}</span>
                            </div>
                            {vk === 'krakenspot' ? (
                              <div className="flex items-center justify-between">
                                <span className="text-[8px] font-black text-slate-500 uppercase tracking-widest">{BORROWING_LABEL}</span>
                                <span className="text-[9px] font-mono font-black text-slate-300">
                                  {levLabel}{maxBorrowingLevel(facts) != null ? ` (of max ${maxBorrowingLevel(facts)}×)` : ''}
                                </span>
                              </div>
                            ) : vk === 'krakenfutures' ? (
                              <div className="flex items-center justify-between">
                                <span className="text-[8px] font-black text-slate-500 uppercase tracking-widest">Margin</span>
                                <span className="text-[9px] font-mono font-black text-slate-300">
                                  {facts?.initial_margin != null ? `Min ${(facts.initial_margin * 100).toFixed(1)}%` : '—'}
                                  {facts?.contract_size != null ? ` · Contract ${facts.contract_size}` : ''}
                                </span>
                              </div>
                            ) : (
                              <div className="flex items-center justify-between">
                                <span className="text-[8px] font-black text-slate-500 uppercase tracking-widest">Contract</span>
                                <span className="text-[9px] font-mono font-black text-slate-300">
                                  {facts?.contract_size != null ? facts.contract_size : '—'}
                                </span>
                              </div>
                            )}
                            {/* 🟢 AM72 — CONTRACT-SPEC STRIP. Venue-native product id,
                                tick size, min order size, and taker fee (bps/side).
                                Sourced from the venue catalog (available-assets);
                                honest-absent ('—') where the venue does not publish. */}
                            <div className="flex items-center justify-between">
                              <span className="text-[8px] font-black text-slate-500 uppercase tracking-widest">Product</span>
                              <span className="text-[9px] font-mono font-black text-slate-300">{facts?.native_symbol || '—'}</span>
                            </div>
                            <div className="flex items-center justify-between">
                              <span className="text-[8px] font-black text-slate-500 uppercase tracking-widest">Tick</span>
                              <span className="text-[9px] font-mono font-black text-slate-300">
                                {facts?.tick_size != null ? facts.tick_size
                                  : facts?.price_increment != null ? facts.price_increment
                                  : facts?.quote_increment != null ? facts.quote_increment : '—'}
                              </span>
                            </div>
                            <div className="flex items-center justify-between">
                              <span className="text-[8px] font-black text-slate-500 uppercase tracking-widest">Min order</span>
                              <span className="text-[9px] font-mono font-black text-slate-300">
                                {facts?.ordermin != null ? `${facts.ordermin} ${facts.base || ''}`.trim()
                                  : facts?.min_market_base_size != null ? facts.min_market_base_size
                                  : facts?.min_block_size != null ? facts.min_block_size : '—'}
                              </span>
                            </div>
                            <div className="flex items-center justify-between">
                              <span className="text-[8px] font-black text-slate-500 uppercase tracking-widest">Fee</span>
                              <span className="text-[9px] font-mono font-black text-slate-300">{takerFeeLabel(vk)}</span>
                            </div>
                            {/* 🟢 AM73 — MODE BADGE: the SAME rule the lane uses
                                (leverage > 1 && pair margin-eligible). Reads the
                                existing leverage — no new field. */}
                            {vk === 'krakenspot' && (() => {
                              const mode = deriveOrderMode({ leverage: Number.isFinite(lv) ? lv : 1, marginEligible: isMarginEligible(facts) });
                              return (
                                <div className="flex items-center justify-between">
                                  <span className="text-[8px] font-black text-slate-500 uppercase tracking-widest">Order mode</span>
                                  <span className={`text-[9px] font-mono font-black px-1.5 py-0.5 rounded ${mode.mode === 'MARGIN' ? 'text-indigo-300 bg-indigo-500/15' : 'text-slate-300 bg-white/5'}`}>{mode.label}</span>
                                </div>
                              );
                            })()}
                          </div>
                        );
                      })()}

                      {/* 🟢 AM70 — HARD BORROWING CHIPS (krakenspot only): the SAME set
                          from lib/spot-margin-facts.js (Cash + leverage_buy ∩ leverage_sell),
                          current level highlighted. Click → subscribe-strategy with
                          {qty, leverage}; rejects render as a toast. */}
                      {venueFromAssetId(strat.asset) === 'krakenspot' && (
                        <div className="space-y-1.5">
                          <span className="text-[8px] font-black text-slate-500 uppercase tracking-widest block">{BORROWING_LABEL}</span>
                          {!isMarginEligible(activeAssetFacts) ? (
                            <p className="text-[9px] font-mono text-amber-400 leading-snug">{SPOT_MARGIN_EUR_ERROR}</p>
                          ) : (
                            <>
                              <div className="flex flex-wrap gap-1.5">
                                {['none', ...deriveBorrowingLevels(activeAssetFacts)].map((c) => {
                                  const cur = parseInt(strat.parameters?.leverage, 10);
                                  const active = c === 'none'
                                    ? (!Number.isFinite(cur) || cur <= 1)
                                    : String(cur) === String(c);
                                  return (
                                    <button
                                      key={String(c)}
                                      type="button"
                                      onClick={(e) => { e.stopPropagation(); deployCardLeverage(strat, c); }}
                                      className={borrowingChipClass(active)}
                                    >
                                      {c === 'none' ? CASH_CHIP_LABEL : `${c}×`}
                                    </button>
                                  );
                                })}
                              </div>
                              <p className="text-[8px] font-mono text-slate-500">{INTEREST_DISCLOSURE}</p>
                            </>
                          )}
                        </div>
                      )}

                      {/* 🟢 AM73 — ORDER-READINESS section (krakenspot only): balance /
                          key perms / margin mode / margin eligibility / last venue
                          verdict. ok===null renders honest-absent (amber). */}
                      {venueFromAssetId(strat.asset) === 'krakenspot' && (
                        <div className="rounded-xl border border-white/5 bg-white/[0.02] px-3 py-2 space-y-1">
                          <span className="text-[8px] font-black text-slate-500 uppercase tracking-widest block">Order readiness</span>
                          {activeReadiness ? activeReadiness.map((r) => (
                            <div key={r.check} className="flex items-center justify-between gap-2">
                              <span className="text-[9px] text-slate-400">{r.check}</span>
                              <span className={`text-[9px] font-mono font-black ${r.ok === true ? 'text-emerald-400' : r.ok === false ? 'text-red-400' : 'text-amber-400'}`}>
                                {r.ok === true ? '✓ ' : r.ok === false ? '✗ ' : '• '}{r.detail}
                              </span>
                            </div>
                          )) : (
                            <span className="text-[9px] font-mono text-slate-500">Probe on Test Connection to load balance / key perms.</span>
                          )}
                        </div>
                      )}

                      <div className="grid grid-cols-2 gap-3 mt-2">
                        <div className="bg-white/[0.02] border border-white/5 rounded-2xl p-3">
                          <span className="text-[8px] font-black text-slate-500 uppercase tracking-widest block mb-1">Realized PnL</span>
                          <span className={`text-[12px] font-mono font-black ${totalPnL >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                            ${totalPnL.toFixed(2)}
                          </span>
                        </div>
                        <div className="bg-white/[0.02] border border-white/5 rounded-2xl p-3">
                          <span className="text-[8px] font-black text-slate-500 uppercase tracking-widest block mb-1">Win Rate</span>
                          <span className={`text-[12px] font-mono font-black ${parseFloat(winRate) >= 50 ? 'text-cyan-400' : 'text-amber-400'}`}>
                            {winRate}%
                          </span>
                        </div>
                      </div>

                      {/* Push F: effective veto cooldown (override or 3×trigger TF, clamped 5–720) */}
                      <div className="flex items-center justify-between bg-white/[0.02] border border-white/5 rounded-xl px-3 py-1.5">
                        <span className="text-[8px] font-black text-slate-500 uppercase tracking-widest">Veto Cooldown</span>
                        <span className="text-[10px] font-mono font-black text-slate-300">{effectiveVetoCooldown} min</span>
                      </div>

                      {currentAssetStrategies.length > 1 && (
                        <div className="flex items-center justify-between mt-2 pt-2 border-t border-white/5">
                          <button 
                            onClick={(e) => { e.stopPropagation(); setCurrentStrategyIndex(prev => (prev - 1 + currentAssetStrategies.length) % currentAssetStrategies.length); }}
                            className="p-1.5 rounded-lg hover:bg-white/5 text-slate-500 hover:text-white transition-colors"
                          >
                            <ChevronDown size={16} className="rotate-90" />
                          </button>
                          <span className="text-[9px] font-black text-slate-600 uppercase tracking-widest">
                            {currentStrategyIndex + 1} / {currentAssetStrategies.length}
                          </span>
                          <button 
                            onClick={(e) => { e.stopPropagation(); setCurrentStrategyIndex(prev => (prev + 1) % currentAssetStrategies.length); }}
                            className="p-1.5 rounded-lg hover:bg-white/5 text-slate-500 hover:text-white transition-colors"
                          >
                            <ChevronDown size={16} className="-rotate-90" />
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
            })()}
          </div>

          <div id="session-logs" className="dark:bg-slate-950 bg-white border dark:border-white/10 border-slate-300/50 rounded-2xl sm:rounded-[2.5rem] flex flex-col overflow-hidden shadow-2xl flex-shrink-0 h-[380px]">
            <div className="px-6 py-4 border-b dark:border-white/5 border-slate-300/50 text-[10px] font-black uppercase dark:text-slate-500 text-slate-600 flex items-center justify-between flex-shrink-0">
              <div className="flex items-center gap-2"><TerminalIcon size={14} className="text-indigo-400" /> Session Logs</div>
              <select
                value={sessionLogAgentFilter}
                onChange={(e) => setSessionLogAgentFilter(e.target.value)}
                className="dark:bg-slate-800/50 bg-white border dark:border-white/10 border-slate-300 rounded-lg px-2 py-1 text-[9px] font-bold dark:text-slate-300 text-slate-600 outline-none focus:ring-1 focus:ring-indigo-500/50"
              >
                <option value="ALL">All (no sweep spam)</option>
                <option value="ROUTER">Router only</option>
                <option value="Sniper">Sniper</option>
                <option value="Watchdog">Watchdog</option>
                <option value="Agent Cortex">Agent Cortex</option>
              </select>
            </div>
            <div className="p-4 overflow-y-auto custom-scrollbar font-mono text-xs space-y-2 flex-grow dark:text-slate-400 text-slate-600">
                {(() => {
                    const DECISION_GRADE_TYPES = ['AGENT_DECISION', 'BILLING_HALT', 'TRAP_SPRUNG', 'TRADE_CLOSE_SKIPPED', 'ROUTER'];
                    const isRouterMode = sessionLogAgentFilter === 'ROUTER';
                    const decisionGrade = sessionLogs.filter(log => {
                        if (!isRouterMode && String(log.log_message || '').startsWith('Kraken Spot sweep active')) return false;
                        if (isRouterMode) return log.log_type === 'ROUTER';
                        return (sessionLogAgentFilter === 'ALL' || log.agent_name === sessionLogAgentFilter)
                        && (log.asset !== 'N/A' || DECISION_GRADE_TYPES.includes(log.log_type));
                    });
                    if (decisionGrade.length === 0) return <div className="text-slate-600 italic">Awaiting agent activity...</div>;
                    const filtered = isRouterMode ? decisionGrade : decisionGrade.filter(log => normalizeAssetSymbol(log.asset) === normalizeAssetSymbol(activeAsset));
                    return filtered.map((log, i) => {
                        const agentColor = log.log_type === 'ROUTER' ? 'text-purple-300' : log.agent_name === 'Sniper' ? 'text-emerald-400' : 
                            log.agent_name === 'Watchdog' ? 'text-rose-400' : 
                            log.agent_name === 'Agent Cortex' ? 'text-indigo-400' : 'text-slate-500';
                        const label = log.log_type === 'ROUTER' ? 'Router' : log.agent_name;
                        
                        return (
                            <div key={i} className={`flex flex-col border-l-2 ${log.log_type === 'ROUTER' ? 'border-purple-500/40 bg-purple-500/5 rounded-r-lg' : 'border-white/5'} pl-3 py-1 hover:bg-white/[0.02] transition-colors`}>
                                <span className={`text-[8px] font-black uppercase tracking-tighter ${agentColor}`}>
                                    {new Date(log.timestamp).toLocaleTimeString()} - {label}{isRouterMode && ` · ${log.asset}`}
                                </span>
                                <span className="text-[9px] dark:text-white/70 text-slate-700 whitespace-pre-wrap leading-relaxed">{log.log_message}</span>
                            </div>
                        );
                    });
                })()}
            </div>
          </div>
          <div id="nexus-chat" className={`dark:bg-slate-950 bg-white border dark:border-white/10 border-slate-300/50 rounded-2xl sm:rounded-[2.5rem] flex flex-col flex-grow overflow-hidden shadow-2xl ${chatMinimized ? 'min-h-0' : 'min-h-[500px]'}`}>
          <div className="px-6 py-4 border-b dark:border-white/5 border-slate-300/50 text-[10px] font-black uppercase dark:text-slate-500 text-slate-600 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <TerminalIcon size={14} className="text-indigo-400" />
                {!riskAssessmentComplete ? (
                  <span className="text-amber-400">⚡ Risk Profile Setup</span>
                ) : (
                  <span>Nexus Agent</span>
                )}
              </div>
              <div className="flex items-center gap-1">
                <button
                  onClick={() => persistChatMinimized(!chatMinimized)}
                  className="text-[9px] font-bold text-slate-500 hover:text-indigo-400 transition-colors px-2 py-1 rounded-lg hover:bg-indigo-500/10"
                  title={chatMinimized ? 'Expand chat' : 'Minimize chat'}
                >
                  {chatMinimized ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                </button>
                <button
                  onClick={() => {
                    setMessages([]);
                    sessionStorage.removeItem('nexus_chat_history');
                  }}
                  className="text-[9px] font-bold text-slate-500 hover:text-red-400 transition-colors px-2 py-1 rounded-lg hover:bg-red-500/10"
                  title="Clear conversation history"
                >
                  Clear
                </button>
              </div>
            </div>
            {!chatMinimized && (<>
            <div className="p-4 overflow-y-auto custom-scrollbar font-mono text-xs space-y-4 flex-grow">
              {messages.map(m => (
                <div key={m.id} className={`flex flex-col gap-2 ${m.role === 'user' ? 'items-end' : 'items-start'}`}>
                    {m.toolInvocations && m.toolInvocations.map(tool => (
                        <div key={tool.toolCallId} className="text-[9px] text-slate-500 italic bg-black/30 px-3 py-1.5 rounded-lg border border-white/5 flex items-center gap-2">
                            {tool.state === 'result' ? <span className="text-emerald-400 font-bold">✓</span> : <Cpu size={10} className="animate-spin text-indigo-400" />}
                            <span>Nexus executing: <span className="font-bold text-slate-400">{tool.toolName}</span></span>
                        </div>
                    ))}
                    {m.content && (
                        <div className={`max-w-[90%] rounded-2xl px-4 py-3 ${m.role === 'user' ? 'dark:bg-indigo-500/10 bg-indigo-100 dark:text-indigo-300 text-indigo-800 dark:border-indigo-500/20 border-indigo-300/50' : 'dark:bg-slate-900/80 bg-slate-100 dark:text-cyan-400 text-cyan-800 dark:border-white/5 border-slate-300/50'}`}>
                            {m.content}
                        </div>
                    )}
                </div>
              ))}
              <div ref={chatEndRef} />
            </div>
            <form onSubmit={handleManualSubmit} className="p-4 border-t dark:border-white/5 border-slate-300/50 dark:bg-slate-900/40 bg-slate-100 flex gap-3">
                <input 
                  className="w-full dark:bg-black/50 bg-white dark:border-white/10 border-slate-300/50 rounded-xl px-4 py-3 text-[11px] font-mono dark:text-white text-slate-900 focus:outline-none focus:border-indigo-500/50" 
                  value={localInput} 
                  onChange={(e) => setLocalInput(e.target.value)} 
                  placeholder="Command Nexus..." 
                />
              <button type="submit" disabled={!localInput?.trim() || isLoading} className={`border rounded-xl px-4 py-3 transition-all flex items-center justify-center min-w-[50px] ${isLoading ? 'bg-indigo-500/40 border-indigo-500/50 text-indigo-200 animate-pulse' : 'bg-indigo-500/20 text-indigo-400 border-indigo-500/30 hover:bg-indigo-500/30'}`}>
                  {isLoading ? <span className="text-[10px] font-black tracking-widest">...</span> : <Send size={16} />}
              </button>
            </form>
            </>)}
          </div>
        </div>
      </main>

      {/* Quick Start Guide — Coach Marks */}
          {tenantId && !quickStartDismissed && (
        <QuickStartGuide
          ref={quickStartRef}
          tenantId={tenantId}
          onBeforeStep={(prevStep, nextStep) => {
            // 🟢 AM74 — ID-BASED step handling. The tour order now lives ONLY in
            // lib/quick-start-config.js; these callbacks resolve the step id from
            // the index so a reorder can never desync the mobile-menu / scanner
            // side effects (the old hardcoded indices were a landmine).
            const stepId = QUICK_START_STEPS[nextStep]?.id;
            const MOBILE_NEEDS_MENU = new Set(['dashboard', 'settings', 'settings-key-name', 'settings-key-secret', 'settings-save', 'discord-setup']);
            if (typeof window !== 'undefined' && window.innerWidth < 768) {
              setShowMobileMenu(MOBILE_NEEDS_MENU.has(stepId));
            }
            setShowScanner(stepId === 'scanner');
          }}
          onAfterStep={(currentStep) => {
            const stepId = QUICK_START_STEPS[currentStep]?.id;
            const MOBILE_NEEDS_MENU = new Set(['dashboard', 'settings', 'settings-key-name', 'settings-key-secret', 'settings-save', 'discord-setup']);
            if (typeof window !== 'undefined' && window.innerWidth < 768) {
              setShowMobileMenu(MOBILE_NEEDS_MENU.has(stepId));
            }
            setShowScanner(stepId === 'scanner');
          }}
          onInitialize={(currentStep) => {
            const stepId = QUICK_START_STEPS[currentStep]?.id;
            const MOBILE_NEEDS_MENU = new Set(['dashboard', 'settings', 'settings-key-name', 'settings-key-secret', 'settings-save', 'discord-setup']);
            if (typeof window !== 'undefined' && window.innerWidth < 768 && MOBILE_NEEDS_MENU.has(stepId)) {
              setShowMobileMenu(true);
            }
            if (stepId === 'scanner') {
              setShowScanner(true);
            }
          }}
          onDismiss={async () => {
            setQuickStartDismissed(true);
            // Save dismissed state via authenticated API
            try {
              await fetch('/api/quick-start', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'Authorization': session?.access_token ? `Bearer ${session.access_token}` : ''
                },
                body: JSON.stringify({ dismissed: true, step: 0 })
              });
            } catch (e) {
              console.error('[QUICKSTART] Failed to save dismissed state:', e);
            }
          }}
          onComplete={async () => {
            setQuickStartDismissed(true);
            try {
              await fetch('/api/quick-start', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'Authorization': session?.access_token ? `Bearer ${session.access_token}` : ''
                },
                body: JSON.stringify({ dismissed: true, step: 8 })
              });
            } catch (e) {
              console.error('[QUICKSTART] Failed to save completion:', e);
            }
          }}
        />
      )}

      {/* 🟢 AM70 — card-level toast (Borrowing-chip deploys). AM64 pattern. */}
      {cardToast && (
        <div
          className={`fixed bottom-5 left-1/2 -translate-x-1/2 z-[400] px-4 py-2.5 rounded-lg border shadow-2xl text-xs font-bold max-w-sm ${
            cardToast.kind === 'error'
              ? 'border-red-500/40 bg-slate-900 text-red-300'
              : 'border-emerald-500/40 bg-slate-900 text-emerald-300'
          }`}
          role="status"
        >
          {cardToast.kind === 'error' ? '✕ ' : '✓ '}{cardToast.text}
        </div>
      )}

      {/* Mobile Chat Notification */}
      <ChatNotification
        chatSelector="#nexus-chat"
        isOnboarding={!riskAssessmentComplete}
      />

      {/* Strategy Edit Modal */}
      {editModalOpen && editingStrategy && (
        <div className="fixed inset-0 z-[200] bg-black/50 backdrop-blur-sm flex items-start sm:items-center justify-center p-3 sm:p-4 overflow-y-auto">
          <div className="bg-slate-900 border border-white/10 rounded-3xl p-5 sm:p-8 pb-8 sm:pb-8 max-w-md w-full shadow-2xl max-h-[88vh] my-auto overflow-y-auto custom-scrollbar">
            <div className="flex items-center justify-between mb-6">
              <h2 className="text-lg font-black uppercase text-white">Edit Strategy</h2>
              <button
                onClick={() => setEditModalOpen(false)}
                className="p-1 hover:bg-white/10 rounded-lg transition-colors"
              >
                <X size={18} className="text-slate-400" />
              </button>
            </div>

            <div className="space-y-4">
              {/* Strategy Name */}
              <div>
                <label className="text-[10px] font-black text-slate-500 uppercase tracking-widest block mb-2">
                  Strategy
                </label>
                <div className="bg-slate-800 border border-white/5 rounded-lg px-3 py-2 text-white text-[10px] font-bold">
                  {editingStrategy.strategy.replace('_V1', '')}
                </div>
              </div>

              {/* Execution Mode */}
              <div>
                <label className="text-[10px] font-black text-slate-500 uppercase tracking-widest block mb-2">
                  Execution Mode
                </label>
                <select
                  value={editingExecutionMode}
                  onChange={(e) => setEditingExecutionMode(e.target.value)}
                  className="w-full bg-slate-800 border border-white/10 rounded-lg px-3 py-2 text-white text-[10px] font-bold outline-none focus:ring-1 focus:ring-indigo-500/50"
                >
                  <option value="PAPER">Paper Trading</option>
                  <option value="LIVE">Live Trading</option>
                </select>
              </div>

              {/* Parameters */}
              {Object.keys(editingParameters).length > 0 ? (
                <div className="border-t border-white/5 pt-4">
                  <h3 className="text-[10px] font-black text-slate-500 uppercase tracking-widest mb-3">Parameters</h3>
                  <div className="space-y-3">
                    {Object.entries(editingParameters).map(([key, value]) => {
                      // FIX 41: dual-platform TF dropdowns render via type:'select'
                      // (macro_tf / trigger_tf only, set in normalizeParametersForEditor).
                      if (value.type === 'select' && Array.isArray(value.options)) {
                        return (
                          <div key={key}>
                            <label className="text-[9px] font-black text-slate-600 uppercase tracking-widest block mb-1">
                              {value.label || key}
                            </label>
                            <select
                              value={editingParameters[key].default}
                              onChange={(e) => setEditingParameters(prev => ({
                                ...prev,
                                [key]: { ...prev[key], default: e.target.value, legacyValue: undefined }
                              }))}
                              className="w-full bg-slate-800 border border-white/10 rounded-lg px-3 py-2 text-white text-[9px] outline-none focus:ring-1 focus:ring-indigo-500/50"
                            >
                              {value.options.map(opt => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.hint ? `${opt.value} — ${opt.hint}` : opt.value}
                                </option>
                              ))}
                            </select>
                          </div>
                        );
                      }
                      return (
                        <div key={key}>
                          <label className="text-[9px] font-black text-slate-600 uppercase tracking-widest block mb-1">
                            {value.label || key}
                          </label>
                          {/* 🟢 AM73 — MODE BADGE next to the leverage input (krakenspot):
                              the SAME rule the lane uses. Reads the edited leverage. */}
                          {key === 'leverage' && venueFromAssetId(editingStrategy.asset) === 'krakenspot' && (() => {
                            const lev = parseInt(editingParameters[key]?.default, 10);
                            const mode = deriveOrderMode({ leverage: Number.isFinite(lev) ? lev : 1, marginEligible: isMarginEligible(activeAssetFacts) });
                            return (
                              <span className={`inline-block mb-1 text-[9px] font-mono font-black px-1.5 py-0.5 rounded ${mode.mode === 'MARGIN' ? 'text-indigo-300 bg-indigo-500/15' : 'text-slate-300 bg-white/5'}`}>{mode.label}</span>
                            );
                          })()}
                          {/* Push F: veto cooldown — empty input clears the override
                              (worker falls back to TF-scaled default 3×trigger, 5–720). */}
                          {key === 'veto_cooldown_minutes' ? (
                            <input
                              type="number"
                              min={value.min}
                              max={value.max}
                              step={value.step}
                              placeholder="default (TF-scaled)"
                              value={editingParameters[key].default ?? ''}
                              onChange={(e) => {
                                const raw = e.target.value;
                                setEditingParameters(prev => ({
                                  ...prev,
                                  [key]: { ...prev[key], default: raw === '' ? '' : parseInt(raw, 10) }
                                }));
                              }}
                              className="w-full bg-slate-800 border border-white/5 rounded-lg px-3 py-2 text-white text-[9px] outline-none focus:ring-1 focus:ring-indigo-500/50"
                            />
                          ) : (
                          <input
                            type={value.type}
                            value={editingParameters[key].default}
                            onChange={(e) => setEditingParameters(prev => ({
                              ...prev,
                              [key]: { ...prev[key], default: value.type === 'number' ? parseFloat(e.target.value) || 0 : e.target.value }
                            }))}
                            className="w-full bg-slate-800 border border-white/5 rounded-lg px-3 py-2 text-white text-[9px] outline-none focus:ring-1 focus:ring-indigo-500/50"
                          />
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div className="text-center py-4 text-slate-600 text-[9px] italic">
                  No parameters to configure
                </div>
              )}

              {/* Action Buttons */}
              <div className="flex gap-3 border-t border-white/5 pt-4 mt-4">
                <button
                  onClick={() => setEditModalOpen(false)}
                  className="flex-1 bg-slate-800 hover:bg-slate-700 text-white font-black text-[9px] uppercase tracking-widest py-2 rounded-lg transition-all border border-white/5"
                >
                  Cancel
                </button>
                <button
                  onClick={saveStrategyChanges}
                  className="flex-1 bg-indigo-600 hover:bg-indigo-500 text-white font-black text-[9px] uppercase tracking-widest py-2 rounded-lg transition-all shadow-lg shadow-indigo-500/20"
                >
                  Save Changes
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Profile Settings Modal */}
      {showProfileModal && (
        <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/50 backdrop-blur-sm" onClick={() => setShowProfileModal(false)}>
          <div className="bg-slate-900 border border-white/10 rounded-2xl p-6 w-full max-w-md mx-4 shadow-2xl overflow-y-auto max-h-[90vh]" onClick={e => e.stopPropagation()}>
            <div className="flex justify-between items-center mb-6">
              <h2 className="text-lg font-black uppercase tracking-wider">Profile Settings</h2>
              <button onClick={() => setShowProfileModal(false)} className="text-slate-500 hover:text-white transition-colors">
                <X size={18} />
              </button>
            </div>

            {/* Signed-in identity + Sign Out. Top-of-modal so it's the first
                thing users see — fixes "I don't know who I'm logged in as" UX. */}
            <div className="flex items-center justify-between bg-slate-950/50 border border-white/5 rounded-xl px-3 py-2.5 mb-4">
              <div className="min-w-0">
                <div className="text-[8px] font-black uppercase tracking-widest text-slate-500">Signed in as</div>
                <div className="text-xs font-mono text-white truncate" title={session?.user?.email || ''}>
                  {session?.user?.email || 'Unknown user'}
                </div>
              </div>
              <button
                onClick={async () => {
                  try {
                    await supabase.auth.signOut();
                  } catch (e) {
                    console.warn('[AUTH] signOut error:', e?.message);
                  } finally {
                    // Hard redirect so all client state (chart refs, websockets, etc.) is cleared.
                    if (typeof window !== 'undefined') window.location.href = '/';
                  }
                }}
                className="flex items-center gap-1.5 bg-red-500/10 hover:bg-red-500/20 text-red-300 border border-red-500/30 px-3 py-1.5 rounded-lg text-[9px] font-black uppercase tracking-widest transition-colors"
              >
                <LogOut size={11} /> Sign Out
              </button>
            </div>

            <div className="space-y-4">
              <div>
                <label className="text-[10px] font-black uppercase tracking-widest text-slate-500 mb-1 block">Full Name</label>
                <input
                  type="text"
                  value={profileFullName}
                  onChange={e => setProfileFullName(e.target.value)}
                  className="w-full bg-slate-950 border border-white/5 rounded-xl px-4 py-3 text-white focus:ring-2 focus:ring-indigo-500/50 outline-none transition-all placeholder:text-slate-700"
                  placeholder="Your name"
                />
              </div>

              <div className="border-t border-white/5 pt-4">
                <h3 className="text-[10px] font-black uppercase tracking-widest text-indigo-400 mb-3">Coinbase API Keys</h3>
                <p className="text-[9px] text-amber-400/80 mb-3 italic">🔒 Keys are encrypted with AES-256 before storage. Never share them with anyone.</p>
                <div className="space-y-3">
                  <input
                    id="api-key-name-input"
                    type="text"
                    value={profileApiKey}
                    onChange={e => setProfileApiKey(e.target.value)}
                    className="w-full bg-slate-950 border border-white/5 rounded-xl px-4 py-3 text-white focus:ring-2 focus:ring-indigo-500/50 outline-none transition-all placeholder:text-slate-700"
                    placeholder="organizations/..."
                  />
                  <input
                    id="api-secret-input"
                    type="password"
                    value={profileApiSecret}
                    onChange={e => setProfileApiSecret(e.target.value)}
                    className="w-full bg-slate-950 border border-white/5 rounded-xl px-4 py-3 text-white focus:ring-2 focus:ring-indigo-500/50 outline-none transition-all placeholder:text-slate-700"
                    placeholder="-----BEGIN EC PRIVATE KEY-----"
                  />
                </div>
              </div>

              <div className="border-t border-white/5 pt-4 hidden sm:block">
                <h3 className="text-[10px] font-black uppercase tracking-widest text-emerald-400 mb-3">Discord Alerts Webhook</h3>
                <input
                  type="url"
                  value={profileWebhookUrl}
                  onChange={e => setProfileWebhookUrl(e.target.value)}
                  className="w-full bg-slate-950 border border-white/5 rounded-xl px-4 py-3 text-white focus:ring-2 focus:ring-indigo-500/50 outline-none transition-all placeholder:text-slate-700"
                  placeholder="https://discord.com/api/webhooks/..."
                />
                <h3 className="text-[10px] font-black uppercase tracking-widest text-emerald-400 mb-3 mt-3">Nexus Agent Discord Webhook</h3>
                <input
                  type="url"
                  value={profileNexusWebhookUrl}
                  onChange={e => setProfileNexusWebhookUrl(e.target.value)}
                  className="w-full bg-slate-950 border border-white/5 rounded-xl px-4 py-3 text-white focus:ring-2 focus:ring-indigo-500/50 outline-none transition-all placeholder:text-slate-700"
                  placeholder="https://discord.com/api/webhooks/..."
                />
              </div>

              {/* Public Rolling Leaderboard Settings */}
              <div className="border-t border-white/5 pt-4">
                <div className="flex items-center justify-between mb-2">
                  <h3 className="text-[10px] font-black uppercase tracking-widest text-amber-400">🏆 Public Rolling Leaderboard</h3>
                  <label className="relative inline-flex items-center cursor-pointer">
                    <input
                      type="checkbox"
                      checked={profileLeaderboardOptIn}
                      onChange={e => setProfileLeaderboardOptIn(e.target.checked)}
                      className="sr-only peer"
                    />
                    <div className="w-8 h-4 bg-slate-800 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-3 after:w-3 after:transition-all peer-checked:bg-amber-500"></div>
                  </label>
                </div>
                <p className="text-[9px] text-slate-500 mb-2">
                  Opt in to display your anonymized performance (size-invariant R & win rate) on the public leaderboard. Defaults to active.
                </p>
                {profileLeaderboardOptIn && (
                  <div>
                    <label className="text-[9px] font-black uppercase tracking-widest text-slate-400 block mb-1">Public Alias (16 chars max)</label>
                    <input
                      type="text"
                      maxLength={16}
                      value={profileAlias}
                      onChange={e => setProfileAlias(e.target.value)}
                      placeholder="e.g. QuantAlpha_01"
                      className="w-full bg-slate-950 border border-white/5 rounded-xl px-4 py-2.5 text-xs text-white focus:ring-2 focus:ring-amber-500/50 outline-none transition-all placeholder:text-slate-700 font-mono"
                    />
                  </div>
                )}
              </div>

              {/* Collective Intelligence / Core Memory Sharing */}
              <div className="border-t border-white/5 pt-4">
                <div className="flex items-center justify-between mb-2">
                  <h3 className="text-[10px] font-black uppercase tracking-widest text-indigo-400">🧠 Collective Intelligence (Core Memories)</h3>
                  <label className="relative inline-flex items-center cursor-pointer">
                    <input
                      type="checkbox"
                      checked={profileShareMemory}
                      onChange={e => setProfileShareMemory(e.target.checked)}
                      className="sr-only peer"
                    />
                    <div className="w-8 h-4 bg-slate-800 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-3 after:w-3 after:transition-all peer-checked:bg-indigo-600"></div>
                  </label>
                </div>
                <p className="text-[9px] text-slate-500">
                  Participate in the cross-tenant AI memory pool. Anonymized trade lesson reflections help calibrate and shield all agents. Defaults to active.
                </p>
              </div>

              {/* Risk Profile Preview (read-only) */}
              <div className="border-t border-white/5 pt-4">
                <h3 className="text-[10px] font-black uppercase tracking-widest text-amber-400 mb-3">⚡ Risk Profile</h3>
                {riskPreview ? (
                  <div className="grid grid-cols-2 gap-2 text-[10px]">
                    <div className="bg-white/[0.03] rounded-lg p-2">
                      <span className="text-[8px] text-slate-500 uppercase tracking-widest font-black block">Balance</span>
                      <span className="text-white font-bold font-mono">${riskPreview.account_balance_usd?.toLocaleString() || '--'}</span>
                    </div>
                    <div className="bg-white/[0.03] rounded-lg p-2">
                      <span className="text-[8px] text-slate-500 uppercase tracking-widest font-black block">Risk / Trade</span>
                      <span className="text-white font-bold font-mono">{riskPreview.risk_per_trade_percent || '--'}%</span>
                    </div>
                    <div className="bg-white/[0.03] rounded-lg p-2">
                      <span className="text-[8px] text-slate-500 uppercase tracking-widest font-black block">Max Position</span>
                      <span className="text-white font-bold font-mono">${riskPreview.max_position_size_usd?.toLocaleString() || '--'}</span>
                    </div>
                    <div className="bg-white/[0.03] rounded-lg p-2">
                      <span className="text-[8px] text-slate-500 uppercase tracking-widest font-black block">Max Leverage</span>
                      <span className="text-white font-bold font-mono">{riskPreview.max_leverage || '--'}x</span>
                    </div>
                    <div className="bg-white/[0.03] rounded-lg p-2">
                      <span className="text-[8px] text-slate-500 uppercase tracking-widest font-black block">Daily ROI Target</span>
                      <span className="text-white font-bold font-mono">${riskPreview.daily_roi_target_usd?.toLocaleString() || '--'}</span>
                    </div>
                    <div className="bg-white/[0.03] rounded-lg p-2">
                      <span className="text-[8px] text-slate-500 uppercase tracking-widest font-black block">Max Trades</span>
                      <span className="text-white font-bold font-mono">{riskPreview.max_concurrent_trades || '--'}</span>
                    </div>
                  </div>
                ) : (
                  <p className="text-[9px] text-slate-500 italic">No risk profile configured yet.</p>
                )}
                <Link
                  href="/settings"
                  className="mt-3 w-full inline-flex items-center justify-center gap-2 bg-amber-600/20 hover:bg-amber-600/30 text-amber-400 border border-amber-500/30 font-black text-[9px] uppercase tracking-widest py-2 rounded-lg transition-all"
                >
                  ⚙️ Edit in Settings →
                </Link>
              </div>

              {/* Billing & Subscription */}
              <div className="border-t border-white/5 pt-4">
                <h3 className="text-[10px] font-black uppercase tracking-widest text-indigo-400 mb-2">💳 Billing & Subscription</h3>
                <div className="flex items-center justify-between bg-slate-950/40 border border-white/5 rounded-xl p-3 mb-3">
                  <div>
                    <span className="text-[8px] font-black uppercase tracking-widest text-slate-500 block">Current Tier</span>
                    <span className="text-xs font-bold text-white uppercase">{billingTier || 'FREE_TRIAL'}</span>
                  </div>
                  <button
                    onClick={handleOpenBillingPortal}
                    disabled={portalLoading}
                    className="text-[9px] font-black uppercase tracking-widest bg-indigo-500/10 hover:bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 px-3 py-1.5 rounded-lg transition-colors disabled:opacity-50"
                  >
                    {portalLoading ? 'Redirecting...' : 'Manage Billing →'}
                  </button>
                </div>
              </div>

              {profileMessage && (
                <p className="text-xs text-emerald-400 font-medium">{profileMessage}</p>
              )}

              <button
                id="api-key-save-btn"
                onClick={async () => {
                  setProfileSaving(true);
                  setProfileMessage('');
                  try {
                    if (profileApiKey && profileApiSecret) {
                      const keyRes = await fetch('/api/configure-api-keys', {
                        method: 'POST',
                        headers: { 
                          'Content-Type': 'application/json',
                          'Authorization': session?.access_token ? `Bearer ${session.access_token}` : ''
                        },
                        body: JSON.stringify({ exchange: 'coinbase', apiKey: profileApiKey, apiSecret: profileApiSecret })
                      });
                      if (!keyRes.ok) throw new Error('Failed to save API keys');
                    }
                    const webhookPayload = {
                      share_memory: profileShareMemory
                    };
                    if (profileWebhookUrl) webhookPayload.notification_webhook_url = profileWebhookUrl;
                    if (profileNexusWebhookUrl) webhookPayload.notification_nexus_webhook_url = profileNexusWebhookUrl;
                    const webhookRes = await fetch('/api/configure-tenant-settings', {
                      method: 'POST',
                      headers: { 
                        'Content-Type': 'application/json',
                        'Authorization': session?.access_token ? `Bearer ${session.access_token}` : ''
                      },
                      body: JSON.stringify(webhookPayload)
                    });
                    if (!webhookRes.ok) throw new Error('Failed to save settings');

                    // Save public profile settings
                    if (session?.access_token) {
                      const profileRes = await fetch('/api/public-profile', {
                        method: 'POST',
                        headers: {
                          'Content-Type': 'application/json',
                          'Authorization': `Bearer ${session.access_token}`
                        },
                        body: JSON.stringify({
                          opt_in: profileLeaderboardOptIn,
                          alias: profileAlias || undefined
                        })
                      });
                      const profileJson = await profileRes.json();
                      if (!profileRes.ok) throw new Error(profileJson.error || 'Failed to update public profile');
                      if (profileJson.alias) setProfileAlias(profileJson.alias);
                    }

                    setProfileMessage('Settings saved successfully.');
                    setTimeout(() => setShowProfileModal(false), 1500);
                  } catch (err) {
                    setProfileMessage(`Error: ${err.message}`);
                  } finally {
                    setProfileSaving(false);
                  }
                }}
                disabled={profileSaving}
                className="w-full bg-indigo-600 hover:bg-indigo-500 text-white font-bold py-3 rounded-xl transition-all flex items-center justify-center gap-2 disabled:opacity-50"
              >
                {profileSaving ? 'Saving...' : 'Save Settings'}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* 🟢 AM74 — shared legal-terms modal (extracted from the inline block so
          auth.js and index.js render the SAME text). mode="blocking" = the legacy
          first-load gate for accounts with no signup flag; jurisdiction is
          collected here ONLY as the fallback. New signups stamp terms_accepted
          via the redirect flag (see the mount effect). */}
      <LegalTermsModal
        open={showLegalModal}
        mode="blocking"
        initialJurisdiction={selectedJurisdiction}
        saving={legalSaving}
        onAccept={async ({ jurisdiction }) => {
          if (!jurisdiction) {
            alert('Please select your jurisdiction to continue.');
            return;
          }
          setLegalSaving(true);
          try {
            const res = await fetch('/api/configure-tenant-settings', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Authorization': session?.access_token ? `Bearer ${session.access_token}` : ''
              },
              body: JSON.stringify({ terms_accepted: true, jurisdiction })
            });
            if (!res.ok) throw new Error('Failed to save legal acceptance');
            setTermsAccepted(true);
            setSelectedJurisdiction(jurisdiction);
            setShowLegalModal(false);
          } catch (e) {
            console.error('Error saving terms:', e);
            alert('Failed to save. Please try again.');
          } finally {
            setLegalSaving(false);
          }
        }}
      />
    </div>
  );
}