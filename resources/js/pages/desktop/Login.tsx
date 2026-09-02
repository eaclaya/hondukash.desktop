import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import axios from 'axios';
import { 
  User, Lock, Server, QrCode, Wifi, WifiOff, 
  Database, Sparkles, ArrowRight, Loader2, Key, Globe, ArrowLeft, Sun, Moon
} from 'lucide-react';
import { db } from '../../lib/db';
import api from '../../lib/axios';
import { t, getLanguage, setLanguage } from '../../lib/i18n';
import { getTheme, setTheme, type Theme } from '../../lib/theme';

function getLoginErrorMessage(err: unknown, apiUrl: string, qrLogin = false): string {
  if (!axios.isAxiosError(err)) {
    return t('loginUnexpectedError');
  }

  if (err.code === 'ECONNABORTED') {
    return t('loginTimeoutError', { apiUrl });
  }

  if (!err.response) {
    return navigator.onLine
      ? t('loginConnectionError', { apiUrl })
      : t('loginOfflineError');
  }

  const status = err.response.status;
  if (status === 401 || status === 403) {
    return t(qrLogin ? 'qrInvalidError' : 'invalidCredentials');
  }
  if (status === 404) {
    return t('loginEndpointError', { apiUrl });
  }
  if (status === 422) {
    return t(qrLogin ? 'qrInvalidError' : 'loginValidationError');
  }
  if (status === 429) {
    return t('loginRateLimitError');
  }
  if (status >= 500) {
    return t('loginServerError', { status });
  }

  return t('loginHttpError', { status });
}

export default function DesktopLogin() {
  const navigate = useNavigate();
  
  // Theme state
  const [theme, setThemeState] = useState<Theme>(getTheme());

  const toggleTheme = () => {
    const next = theme === 'light' ? 'dark' : 'light';
    setTheme(next);
    setThemeState(next);
  };
  
  // Step navigation: 'tenant' | 'credentials'
  const [step, setStep] = useState<'tenant' | 'credentials' | 'terminal'>('tenant');

  // The terminal binding. A register is tied to one store and one account per
  // payment method for the life of the session — changing either mid-shift
  // would post takings to the wrong place with nothing on the sale recording
  // which was in force at the time.
  const [availableStores, setAvailableStores] = useState<any[]>([]);
  const [availableAccounts, setAvailableAccounts] = useState<any[]>([]);
  const [selectedStoreId, setSelectedStoreId] = useState('');
  const [cashAccountId, setCashAccountId] = useState('');
  const [cardAccountId, setCardAccountId] = useState('');
  const [transferAccountId, setTransferAccountId] = useState('');
  const [tenantCode, setTenantCode] = useState('merchant');
  
  // Credentials States
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [apiUrl, setApiUrl] = useState('http://localhost:8000');
  const [deviceName, setDeviceName] = useState('terminal_01');
  const [isQrMode, setIsQrMode] = useState(false);
  const [qrToken, setQrToken] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isOnline, setIsOnline] = useState(navigator.onLine);

  // Monitor network status
  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    // Load saved API URL / Tenant code if any
    db.syncState.get('apiUrl').then((record) => {
      if (record?.value) {
        setApiUrl(record.value);
      }
    });
    db.syncState.get('tenantCode').then((record) => {
      if (record?.value) {
        setTenantCode(record.value);
      }
    });

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  /**
   * Move to the binding step, loading the accounts it offers.
   *
   * The account list rides on the app config rather than the auth response, so
   * it is read from what the last sync stored and only fetched when that is
   * missing — a terminal completing this step after an update should not need
   * to be online again just to name its drawer.
   */
  const enterTerminalSetup = async (stores: any[], primaryStore: any) => {
    setAvailableStores(stores || []);
    setSelectedStoreId(primaryStore?.id || (stores?.length === 1 ? stores[0].id : ''));

    let accounts: any[] = [];
    try {
      const cached = await db.syncState.get('config');
      accounts = cached?.value?.payments?.accounts || [];
      if (accounts.length === 0) {
        const response = await api.get('/api/v1/config');
        await db.syncState.put({ key: 'config', value: response.data });
        accounts = response.data?.payments?.accounts || [];
      }
    } catch (err) {
      console.error('Could not load payment accounts', err);
    }
    setAvailableAccounts(accounts);

    const existing = await db.syncState.get('paymentAccounts');
    if (existing?.value) {
      setCashAccountId(existing.value.cash || '');
      setCardAccountId(existing.value.credit_card || '');
      setTransferAccountId(existing.value.bank_transfer || '');
    }

    setStep('terminal');
  };

  const handleTerminalConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    const store = availableStores.find(s => s.id === selectedStoreId);
    if (!store || !cashAccountId || !cardAccountId) return;

    setLoading(true);
    try {
      await db.syncState.put({ key: 'store', value: store });
      await db.syncState.put({
        key: 'paymentAccounts',
        value: {
          cash: cashAccountId,
          credit_card: cardAccountId,
          bank_transfer: transferAccountId || null,
        },
      });
      navigate('/pos');
    } finally {
      setLoading(false);
    }
  };

  // A session that predates the binding lands straight on this step: the token
  // is still good, so there is nothing to gain from making the cashier type
  // their password again to name an account.
  useEffect(() => {
    (async () => {
      const [token, bound, storesRow, storeRow] = await Promise.all([
        db.syncState.get('token'),
        db.syncState.get('paymentAccounts'),
        db.syncState.get('stores'),
        db.syncState.get('store'),
      ]);
      if (token?.value && !bound?.value) {
        await enterTerminalSetup(storesRow?.value || [], storeRow?.value || null);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Handle Tenant Code Verification step
  const handleTenantNext = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tenantCode.trim()) return;

    setError(null);
    let resolvedUrl = '';
    
    // Determine the URL based on tenant code
    const code = tenantCode.trim().toLowerCase();
    if (code.startsWith('http://') || code.startsWith('https://')) {
      resolvedUrl = code;
    } else if (code === 'localhost') {
      resolvedUrl = 'http://localhost:8000';
    } else {
      resolvedUrl = `https://${code}.hondukash.com`;
    }

    setApiUrl(resolvedUrl);
    
    try {
      // Save details locally in database
      await db.syncState.put({ key: 'tenantCode', value: code });
      await db.syncState.put({ key: 'apiUrl', value: resolvedUrl });
      
      setStep('credentials');
    } catch (err: any) {
      setError('Failed to configure local settings: ' + err.message);
    }
  };

  const handleStandardLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);

    try {
      // Call Laravel REST Auth Login endpoint
      const response = await api.post('/api/v1/auth/login', {
        email,
        password,
        device_name: deviceName,
        platform: 'desktop',
      });

      const { token, user, store, stores, tenant } = response.data;

      // Save auth context in Dexie
      await db.syncState.put({ key: 'token', value: token });
      await db.syncState.put({ key: 'user', value: user });
      await db.syncState.put({ key: 'store', value: store });
      await db.syncState.put({ key: 'stores', value: stores });
      if (tenant) {
        await db.syncState.put({ key: 'tenant', value: tenant });
      }

      await enterTerminalSetup(stores, store);
    } catch (err: unknown) {
      console.error(err);
      setError(getLoginErrorMessage(err, apiUrl));
    } finally {
      setLoading(false);
    }
  };

  const handleQrLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!qrToken.trim()) return;

    setLoading(true);
    setError(null);

    try {
      const response = await api.post('/api/v1/auth/qr-login', {
        token: qrToken,
        device_name: deviceName,
        platform: 'desktop',
      });

      const { token, user, store, stores, tenant } = response.data;

      await db.syncState.put({ key: 'token', value: token });
      await db.syncState.put({ key: 'user', value: user });
      await db.syncState.put({ key: 'store', value: store });
      await db.syncState.put({ key: 'stores', value: stores });
      if (tenant) {
        await db.syncState.put({ key: 'tenant', value: tenant });
      }

      await enterTerminalSetup(stores, store);
    } catch (err: unknown) {
      console.error(err);
      setError(getLoginErrorMessage(err, apiUrl, true));
    } finally {
      setLoading(false);
    }
  };

  // Seed rich demo database and navigate to POS immediately
  const handleDemoOfflineMode = async () => {
    setLoading(true);
    setError(null);
    try {
      await db.products.clear();
      await db.clients.clear();
      await db['tax-rates'].clear();
      await db.categories.clear();
      await db.pendingInvoices.clear();
      await db.syncState.clear();

      // Seed Tax Rates
      const taxRates = [
        { id: 'tax-15', name: 'Standard VAT (15%)', rate: 15, updated_at: new Date().toISOString() },
        { id: 'tax-0', name: 'Exempt (0%)', rate: 0, updated_at: new Date().toISOString() },
        { id: 'tax-10', name: 'Service Charge (10%)', rate: 10, updated_at: new Date().toISOString() },
      ];
      await db['tax-rates'].bulkPut(taxRates);

      // Seed Categories
      const categories = [
        { id: 'cat-coffee', name: 'Espresso Coffee Drinks', updated_at: new Date().toISOString() },
        { id: 'cat-beans', name: 'Roasted Coffee Beans', updated_at: new Date().toISOString() },
        { id: 'cat-bakery', name: 'Fresh Bakery & Pastries', updated_at: new Date().toISOString() },
        { id: 'cat-acc', name: 'Brewing Accessories', updated_at: new Date().toISOString() },
      ];
      await db.categories.bulkPut(categories);

      // Seed Products
      const products = [
        { id: 'p-1', sku: 'ESP-SGL', name: 'Single Espresso Shot', description: 'Freshly pulled organic espresso shot', barcode: '880101', is_service: 0, base_price: 3.50, base_cost: 0.50, category_id: 'cat-coffee', tax_rate_id: 'tax-15', is_active: 1, updated_at: new Date().toISOString() },
        { id: 'p-2', sku: 'CAP-LRG', name: 'Large Cappuccino', description: 'Double shot espresso with steamed milk foam', barcode: '880102', is_service: 0, base_price: 4.95, base_cost: 0.80, category_id: 'cat-coffee', tax_rate_id: 'tax-15', is_active: 1, updated_at: new Date().toISOString() },
        { id: 'p-3', sku: 'AMR-MED', name: 'Medium Americano', description: 'Espresso shots with hot water', barcode: '880103', is_service: 0, base_price: 3.95, base_cost: 0.40, category_id: 'cat-coffee', tax_rate_id: 'tax-15', is_active: 1, updated_at: new Date().toISOString() },
        { id: 'p-4', sku: 'ETH-BAG', name: 'Ethiopian Yirgacheffe Beans (250g)', description: 'Light roast single origin beans', barcode: '880201', is_service: 0, base_price: 18.00, base_cost: 8.50, category_id: 'cat-beans', tax_rate_id: 'tax-0', is_active: 1, updated_at: new Date().toISOString() },
        { id: 'p-5', sku: 'COL-BAG', name: 'Colombian Supremo Beans (250g)', description: 'Medium roast full body beans', barcode: '880202', is_service: 0, base_price: 16.50, base_cost: 7.00, category_id: 'cat-beans', tax_rate_id: 'tax-0', is_active: 1, updated_at: new Date().toISOString() },
        { id: 'p-6', sku: 'CR-BUTR', name: 'Butter Croissant', description: 'Flaky French butter pastry', barcode: '880301', is_service: 0, base_price: 3.25, base_cost: 0.90, category_id: 'cat-bakery', tax_rate_id: 'tax-10', is_active: 1, updated_at: new Date().toISOString() },
        { id: 'p-7', sku: 'MUF-BLU', name: 'Blueberry Muffin', description: 'Freshly baked muffin with real blueberries', barcode: '880302', is_service: 0, base_price: 3.50, base_cost: 1.10, category_id: 'cat-bakery', tax_rate_id: 'tax-10', is_active: 1, updated_at: new Date().toISOString() },
        { id: 'p-8', sku: 'DRP-V60', name: 'Hario V60 Dripper', description: 'Ceramic coffee dripper size 02', barcode: '880401', is_service: 0, base_price: 25.00, base_cost: 12.00, category_id: 'cat-acc', tax_rate_id: 'tax-15', is_active: 1, updated_at: new Date().toISOString() },
        { id: 'p-9', sku: 'KTL-ELC', name: 'Electric Gooseneck Kettle', description: 'Temperature control water kettle', barcode: '880402', is_service: 0, base_price: 95.00, base_cost: 45.00, category_id: 'cat-acc', tax_rate_id: 'tax-15', is_active: 1, updated_at: new Date().toISOString() },
      ];
      await db.products.bulkPut(products);

      // Seed Clients
      const clients = [
        { id: 'c-1', name: 'Walk-in Customer', email: null, phone: null, identification_number: 'GEN-01', updated_at: new Date().toISOString() },
        { id: 'c-2', name: 'Sarah Connor', email: 'sconnor@cyberdyne.com', phone: '+1 555-0199', identification_number: 'ID-9021', updated_at: new Date().toISOString() },
        { id: 'c-3', name: 'Marcus Aurelius', email: 'philosopher@rome.gov', phone: '+39 06-12345', identification_number: 'ID-7721', updated_at: new Date().toISOString() },
        { id: 'c-4', name: 'Bruce Wayne', email: 'bruce@waynecorp.com', phone: '+1 732-9012', identification_number: 'ID-0007', updated_at: new Date().toISOString() },
      ];
      await db.clients.bulkPut(clients);

      // Save auth details in syncState
      await db.syncState.put({ key: 'token', value: 'demo_token_12345' });
      await db.syncState.put({ key: 'user', value: { id: 'demo-user', name: 'John Cashier', role: 'Store Cashier' } });
      await db.syncState.put({ key: 'store', value: { id: 'store-demo', name: 'Hondukash Cafe - Store Alpha', code: 'STA' } });
      await db.syncState.put({ 
        key: 'stores', 
        value: [
          { id: 'store-demo', name: 'Hondukash Cafe - Store Alpha', code: 'STA' },
          { id: 'store-demo-2', name: 'Hondukash Cafe - Store Beta', code: 'STB' }
        ] 
      });
      await db.syncState.put({ key: 'tenantCode', value: 'demo' });
      await db.syncState.put({ key: 'apiUrl', value: 'http://localhost:8000' });
      await db.syncState.put({ key: 'last_sync_timestamp', value: Math.floor(Date.now() / 1000) });

      navigate('/pos');
    } catch (err: any) {
      console.error(err);
      setError('Failed to seed local database mock files: ' + err.message);
    } finally {
      setLoading(false);
    }
  };

  const toggleQrMode = () => {
    setIsQrMode(!isQrMode);
    setError(null);
  };

  return (
    <div className="relative min-h-screen bg-zinc-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100 overflow-hidden flex items-center justify-center font-sans p-6 transition-colors duration-200">
      {/* Decorative Background Minimalist Gradients */}
      <div className="absolute top-[-20%] left-[-10%] w-[50%] h-[50%] rounded-full bg-zinc-200/50 dark:bg-zinc-900/10 blur-[150px] pointer-events-none" />
      <div className="absolute bottom-[-20%] right-[-10%] w-[50%] h-[50%] rounded-full bg-zinc-200/50 dark:bg-zinc-900/10 blur-[150px] pointer-events-none" />

      {/* Connection, Theme & Language Selector Bar */}
      <div className="absolute top-4 right-4 flex items-center gap-3">
        {/* Theme Toggle Button */}
        <button
          onClick={toggleTheme}
          className="flex items-center justify-center w-8 h-8 rounded-full bg-white dark:bg-zinc-900/60 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-300 transition cursor-pointer"
          title={theme === 'light' ? 'Switch to Dark Mode' : 'Switch to Light Mode'}
        >
          {theme === 'light' ? <Moon className="w-4 h-4" /> : <Sun className="w-4 h-4" />}
        </button>

        <button
          onClick={() => setLanguage(getLanguage() === 'es' ? 'en' : 'es')}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white dark:bg-zinc-900/60 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 text-xs font-semibold text-zinc-700 dark:text-zinc-300 transition cursor-pointer"
        >
          <Globe className="w-3.5 h-3.5 text-zinc-500 dark:text-zinc-400" />
          <span>{getLanguage().toUpperCase()}</span>
        </button>

        <div className="flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-white dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800 text-xs font-medium text-zinc-700 dark:text-zinc-300">
          {isOnline ? (
            <>
              <span className="relative flex h-2 w-2">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500"></span>
              </span>
              <span className="text-emerald-600 dark:text-emerald-400">{t('online')}</span>
            </>
          ) : (
            <>
              <span className="h-2 w-2 rounded-full bg-red-500"></span>
              <span className="text-red-500 dark:text-red-400">{t('offlineCache')}</span>
            </>
          )}
        </div>
      </div>

      <div className="w-full max-w-[480px] z-10 flex flex-col gap-6">
        {/* Brand Header */}
        <div className="text-center flex flex-col items-center gap-2">
          <div className="w-16 h-16 rounded-2xl bg-zinc-950 dark:bg-white flex items-center justify-center shadow-sm border border-zinc-200 dark:border-zinc-800 text-white dark:text-zinc-950">
            <img src="/logo.svg" className="w-10 h-10 object-contain" alt="Logo" />
          </div>
          <h1 className="text-3xl font-extrabold tracking-tight text-zinc-900 dark:text-white mt-4 font-sans">
            Hondukash
          </h1>
          <p className="text-zinc-500 dark:text-zinc-400 text-sm">{t('loginTitle')}</p>
        </div>

        {/* Main Card */}
        <div className="glass-panel rounded-3xl p-8 glow-neutral flex flex-col gap-6 relative border border-zinc-200 dark:border-zinc-800/80 shadow-xl shadow-zinc-100 dark:shadow-none">
          {error && (
            <div role="alert" className="px-4 py-3 rounded-xl bg-red-50 dark:bg-red-950/20 border border-red-200 dark:border-red-900/30 text-red-600 dark:text-red-400 text-xs leading-relaxed font-medium">
              {error}
            </div>
          )}

          {step === 'terminal' ? (
            /* STEP 3: Bind this terminal to a store and its accounts */
            <form onSubmit={handleTerminalConfirm} className="flex flex-col gap-5">
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                  <Server className="w-4 h-4 text-zinc-500 dark:text-zinc-400" />
                  <span>{t('terminalBindingHeader')}</span>
                </div>
                <p className="text-[11px] text-zinc-500 dark:text-zinc-400 leading-normal">
                  {t('terminalBindingDescription')}
                </p>
              </div>

              <div className="flex flex-col gap-2">
                <label className="text-[10px] text-zinc-500 font-semibold uppercase tracking-wider">
                  {t('assignedStoreLabel')}
                </label>
                <select
                  required
                  value={selectedStoreId}
                  onChange={(e) => setSelectedStoreId(e.target.value)}
                  className="w-full px-3 py-2 bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-lg text-zinc-800 dark:text-zinc-300 text-xs focus:border-zinc-900 dark:focus:border-zinc-100 outline-none transition"
                >
                  <option value="">{t('selectStorePlaceholder')}</option>
                  {availableStores.map(st => (
                    <option key={st.id} value={st.id}>{st.name} ({st.code})</option>
                  ))}
                </select>
              </div>

              <div className="flex flex-col gap-2">
                <label className="text-[10px] text-zinc-500 font-semibold uppercase tracking-wider">
                  {t('cashAccountLabel')}
                </label>
                <select
                  required
                  value={cashAccountId}
                  onChange={(e) => setCashAccountId(e.target.value)}
                  className="w-full px-3 py-2 bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-lg text-zinc-800 dark:text-zinc-300 text-xs focus:border-zinc-900 dark:focus:border-zinc-100 outline-none transition"
                >
                  <option value="">{t('selectAccountPlaceholder')}</option>
                  {availableAccounts.filter(a => a.is_cash_account).map(a => (
                    <option key={a.id} value={a.id}>{a.label}</option>
                  ))}
                </select>
              </div>

              <div className="flex flex-col gap-2">
                <label className="text-[10px] text-zinc-500 font-semibold uppercase tracking-wider">
                  {t('cardAccountLabel')}
                </label>
                <select
                  required
                  value={cardAccountId}
                  onChange={(e) => setCardAccountId(e.target.value)}
                  className="w-full px-3 py-2 bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-lg text-zinc-800 dark:text-zinc-300 text-xs focus:border-zinc-900 dark:focus:border-zinc-100 outline-none transition"
                >
                  <option value="">{t('selectAccountPlaceholder')}</option>
                  {availableAccounts.filter(a => a.is_bank_account).map(a => (
                    <option key={a.id} value={a.id}>{a.label}</option>
                  ))}
                </select>
              </div>

              <div className="flex flex-col gap-2">
                <label className="text-[10px] text-zinc-500 font-semibold uppercase tracking-wider">
                  {t('transferAccountLabel')} <span className="normal-case font-normal text-zinc-400">({t('optionalLabel')})</span>
                </label>
                <select
                  value={transferAccountId}
                  onChange={(e) => setTransferAccountId(e.target.value)}
                  className="w-full px-3 py-2 bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-lg text-zinc-800 dark:text-zinc-300 text-xs focus:border-zinc-900 dark:focus:border-zinc-100 outline-none transition"
                >
                  <option value="">{t('transferAccountNone')}</option>
                  {availableAccounts.filter(a => a.is_bank_account).map(a => (
                    <option key={a.id} value={a.id}>{a.label}</option>
                  ))}
                </select>
              </div>

              <button
                type="submit"
                disabled={loading || !selectedStoreId || !cashAccountId || !cardAccountId}
                className="w-full mt-2 bg-zinc-950 hover:bg-zinc-900 disabled:bg-zinc-800 text-white dark:bg-white dark:text-zinc-950 dark:hover:bg-zinc-100 dark:disabled:bg-zinc-200 disabled:opacity-50 font-semibold py-3 px-4 rounded-xl text-sm flex items-center justify-center gap-2 hover:shadow-md active:scale-[0.98] transition cursor-pointer"
              >
                {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : (
                  <>
                    {t('confirmLaunchRegister')}
                    <ArrowRight className="w-4 h-4" />
                  </>
                )}
              </button>
            </form>
          ) : step === 'tenant' ? (
            /* STEP 1: Tenant Code Form */
            <form onSubmit={handleTenantNext} className="flex flex-col gap-5">
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                  <Server className="w-4 h-4 text-zinc-500 dark:text-zinc-400" />
                  <span>{t('connectTenantHeader')}</span>
                </div>
                <p className="text-[11px] text-zinc-500 dark:text-zinc-400 leading-normal">
                  {t('enterTenantCodeDescription')}
                </p>
                <div className="relative mt-1">
                  <span className="absolute inset-y-0 left-0 flex items-center pl-3.5 text-zinc-400 dark:text-zinc-500">
                    <Server className="w-4 h-4" />
                  </span>
                  <input
                    type="text"
                    required
                    value={tenantCode}
                    onChange={(e) => setTenantCode(e.target.value)}
                    className="w-full pl-10 pr-4 py-3 bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl text-zinc-900 dark:text-zinc-100 placeholder-zinc-400 dark:placeholder-zinc-600 text-sm focus:border-zinc-900 dark:focus:border-zinc-100 focus:ring-1 focus:ring-zinc-900 dark:focus:ring-zinc-100 outline-none transition"
                    placeholder={t('tenantCodePlaceholder')}
                  />
                </div>
              </div>

              <button
                type="submit"
                className="w-full mt-2 bg-zinc-950 hover:bg-zinc-900 text-white dark:bg-white dark:text-zinc-950 dark:hover:bg-zinc-100 font-semibold py-3 px-4 rounded-xl text-sm flex items-center justify-center gap-2 hover:shadow-md hover:shadow-zinc-200 dark:hover:shadow-none active:scale-[0.98] transition cursor-pointer"
              >
                {t('verifyConnect')}
                <ArrowRight className="w-4 h-4" />
              </button>
            </form>
          ) : (
            /* STEP 2: Credentials Login (Form / QR) */
            <div className="flex flex-col gap-5">
              {/* Back to tenant step */}
              <div className="flex items-center justify-between pb-1 border-b border-zinc-200 dark:border-zinc-800">
                <button
                  type="button"
                  onClick={() => setStep('tenant')}
                  className="flex items-center gap-1 text-xs font-semibold text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white transition"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  <span>{t('backToConnect')}</span>
                </button>
                <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-900 dark:text-zinc-100 bg-zinc-100 dark:bg-zinc-800 px-2 py-0.5 rounded border border-zinc-200 dark:border-zinc-700 max-w-[180px] truncate" title={apiUrl}>
                  {tenantCode}
                </span>
              </div>

              {!isQrMode ? (
                <form onSubmit={handleStandardLogin} className="flex flex-col gap-5">
                  <div className="flex flex-col gap-2">
                    <label className="text-xs font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">{t('emailLabel')}</label>
                    <div className="relative">
                      <span className="absolute inset-y-0 left-0 flex items-center pl-3.5 text-zinc-400 dark:text-zinc-500">
                        <User className="w-4 h-4" />
                      </span>
                      <input
                        type="email"
                        required
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        className="w-full pl-10 pr-4 py-3 bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl text-zinc-900 dark:text-zinc-100 placeholder-zinc-400 dark:placeholder-zinc-600 text-sm focus:border-zinc-900 dark:focus:border-zinc-100 focus:ring-1 focus:ring-zinc-900 dark:focus:ring-zinc-100 outline-none transition"
                        placeholder="cashier@store.com"
                      />
                    </div>
                  </div>

                  <div className="flex flex-col gap-2">
                    <label className="text-xs font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">{t('passwordLabel')}</label>
                    <div className="relative">
                      <span className="absolute inset-y-0 left-0 flex items-center pl-3.5 text-zinc-400 dark:text-zinc-500">
                        <Lock className="w-4 h-4" />
                      </span>
                      <input
                        type="password"
                        required
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        className="w-full pl-10 pr-4 py-3 bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl text-zinc-900 dark:text-zinc-100 placeholder-zinc-400 dark:placeholder-zinc-600 text-sm focus:border-zinc-900 dark:focus:border-zinc-100 focus:ring-1 focus:ring-zinc-900 dark:focus:ring-zinc-100 outline-none transition"
                        placeholder="••••••••••••"
                      />
                    </div>
                  </div>

                  <div className="flex flex-col gap-2">
                    <label className="text-[10px] text-zinc-500 font-semibold uppercase tracking-wider">{t('deviceNameLabel')}</label>
                    <input
                      type="text"
                      required
                      value={deviceName}
                      onChange={(e) => setDeviceName(e.target.value)}
                      className="w-full px-3 py-2 bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-lg text-zinc-800 dark:text-zinc-300 text-xs focus:border-zinc-900 dark:focus:border-zinc-100 outline-none transition"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={loading}
                    className="w-full mt-2 bg-zinc-950 hover:bg-zinc-900 disabled:bg-zinc-800 text-white dark:bg-white dark:text-zinc-950 dark:hover:bg-zinc-100 dark:disabled:bg-zinc-200 disabled:opacity-50 font-semibold py-3 px-4 rounded-xl text-sm flex items-center justify-center gap-2 hover:shadow-md active:scale-[0.98] transition cursor-pointer"
                  >
                    {loading ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        {t('authenticatingCashier')}
                      </>
                    ) : (
                      <>
                        {t('signInPOS')}
                        <ArrowRight className="w-4 h-4" />
                      </>
                    )}
                  </button>
                </form>
              ) : (
                /* QR Login Mode */
                <form onSubmit={handleQrLogin} className="flex flex-col gap-5 text-center">
                  <div className="flex flex-col items-center gap-4 py-2">
                    <div className="w-40 h-40 bg-zinc-100 dark:bg-zinc-950 rounded-2xl border-2 border-dashed border-zinc-200 dark:border-zinc-800 flex flex-col items-center justify-center relative group overflow-hidden">
                      <div className="absolute inset-0 bg-zinc-500/5 animate-pulse" />
                      <div className="w-full h-0.5 bg-zinc-400 dark:bg-zinc-500 absolute top-1/2 left-0 shadow-glow animate-bounce" />
                      <QrCode className="w-16 h-16 text-zinc-400 dark:text-zinc-700 group-hover:text-zinc-900 dark:group-hover:text-white transition" />
                    </div>
                    <div className="flex flex-col gap-1">
                      <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-200">{t('qrTitle')}</h3>
                      <p className="text-zinc-500 dark:text-zinc-400 text-xs px-6">{t('qrSub')}</p>
                    </div>
                  </div>

                  <div className="flex flex-col gap-2 text-left">
                    <label className="text-xs font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">{t('qrTokenKey')}</label>
                    <div className="relative">
                      <span className="absolute inset-y-0 left-0 flex items-center pl-3.5 text-zinc-400 dark:text-zinc-500">
                        <Key className="w-4 h-4" />
                      </span>
                      <input
                        type="text"
                        required
                        value={qrToken}
                        onChange={(e) => setQrToken(e.target.value)}
                        className="w-full pl-10 pr-4 py-3 bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl text-zinc-900 dark:text-zinc-100 placeholder-zinc-400 dark:placeholder-zinc-600 text-sm focus:border-zinc-900 dark:focus:border-zinc-100 outline-none transition"
                        placeholder={t('qrPlaceholder')}
                      />
                    </div>
                  </div>

                  <button
                    type="submit"
                    disabled={loading}
                    className="w-full bg-zinc-950 hover:bg-zinc-900 disabled:opacity-50 text-white dark:bg-white dark:text-zinc-950 dark:hover:bg-zinc-100 font-semibold py-3 px-4 rounded-xl text-sm flex items-center justify-center gap-2 active:scale-[0.98] transition cursor-pointer"
                  >
                    {loading ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <>
                        {t('qrSubmitBtn')}
                        <ArrowRight className="w-4 h-4" />
                      </>
                    )}
                  </button>
                </form>
              )}

              {/* Toggle Login Option */}
              <div className="text-center">
                <button
                  type="button"
                  onClick={toggleQrMode}
                  className="text-xs font-semibold text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-300 transition"
                >
                  {isQrMode ? t('toggleStandardLogin') : t('toggleQrLogin')}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
