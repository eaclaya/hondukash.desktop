import { PaymentAccountFields } from '../../components/desktop/PaymentAccountFields';
import { CloseRegisterDialog } from '../../components/desktop/CloseRegisterDialog';
import { CollectPendingPanel } from '../../components/desktop/CollectPendingPanel';
import {
  cashManagementEnabled, DRAWER_KICK, fetchRegisterStatus, registerCashAccount, saleNeedsAnOpenRegister, sharedRegisterAfter, terminalReady,
  type HeldRegister, type RegisterSession, type RegisterWaiver,
} from '../../lib/register';
import { canPickSeller, defaultSeller, readSellerSettings } from '../../lib/seller';
import { changeFor } from '../../lib/collections';
import { cents } from '../../lib/money';
import { canModifyLocally } from '../../lib/sync_retry';
import {
  mayChooseCreditDays, mayCreateInvoice, mayCreateQuote, mayDeepDiscount, mayDiscount, maySellBelowCost,
  mayTakePayment, mayTypePrice, mayTypeQuotePrice, readPermissions,
} from '../../lib/permissions';
import {
  committedTypedPrice, linesPinnedWithoutRight, linesUnderCostFloor, typedPriceShown,
} from '../../lib/typed_price';
import {
  CASH, CREDIT, billingClientFor, creditRefusalMessage, creditSaleRefusal, creditTermFor, dueDateFor, mayOfferCredit,
  mayTypeAnyCreditDay, offeredCreditDays, postsToAccountNow, readCreditTerms, reservedCredit,
  spendableCredit, type PaymentType, type QueuedCreditSale,
} from '../../lib/credit';
import { businessDate, clockIsBehindBusinessDay, readTenantCalendar } from '../../lib/issue_date';
import { documentTags, offeredDocumentTags } from '../../lib/document_tags';
import {
  chosenInvoiceType, invoiceTypeById, pushedInvoiceTypeId, readInvoiceTypes, sellableInvoiceTypes,
  takesStockAtCreation,
} from '../../lib/invoice_types';
import { lineStock, productReserved, refusingShortfalls, reservedShortfalls, stockShortfalls, type StockLevel, type StockLine } from '../../lib/stock';
import { linesOverDiscountThreshold, typedDiscountCeiling } from '../../lib/line_discounts';
import { awaitsApproval } from '../../lib/client_approval';
import { ReadinessPanel } from '../../components/desktop/ReadinessPanel';
import { hasReadinessFindings, terminalReadiness } from '../../lib/readiness';
import {
  anchorClientOf, documentClientName, documentClientTaxId, preselectedClientOf,
  typedClientFields, TYPED_NAME_MAX, TYPED_TAX_ID_MAX,
} from '../../lib/counter_sale';
import { nowIso } from '../../lib/clock';
import { registerTill, registerTrigger } from '../../lib/qa_bridge';
import { catalogBelongsToAnotherStore } from '../../lib/store_catalog';
import { readPaymentConfiguration, availablePaymentMethods as getAvailablePaymentMethods, accountsForMethod, cashPaymentConfiguration, validPaymentBindings, hasCashBinding, canonicalPaymentMethod, type PaymentBindings } from '../../lib/payments';
import React, { useState, useEffect, useRef, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import { 
  Search, Plus, Minus, Trash2, Settings, RefreshCw, UserPlus, 
  Receipt, CreditCard, Check, X,
  Store, BookOpen, Database, LogOut, Wifi, WifiOff, CheckCircle2, Globe,
  ShoppingBag, Package, Users, FileText, Eye, ShieldCheck,
  User, ShoppingCart, Edit, Sun, Moon, ChevronDown, CloudCog, AlertCircle, Clock3, ArrowLeft, MoreVertical, Wallet, Lock, Loader2
} from 'lucide-react';
import { clientAddress } from '../../lib/client_sync';
import { db, overridesForStore, recentInvoices, recentQuotes, searchClients, searchProducts, type LocalProduct, type LocalClient, type LocalPriceList, type PendingInvoice, type LocalQuote } from '../../lib/db';
import { useSync } from '../../hooks/useSync';
import { t, getLanguage, setLanguage } from '../../lib/i18n';
import { getTheme, setTheme, type Theme } from '../../lib/theme';
import { ITEM_PRICE_LIST_NONE, OfflinePricingCalculator } from '../../lib/pricing_calculator';
import { buildReceiptText, type ReceiptLabels } from '../../lib/receipt';

/**
 * One line of a stored document, showing what was actually charged for it.
 *
 * Reads the line's own snapshots first and the catalogue only as a fallback:
 * a document opened months after the sale should show the price, tax and
 * discount that applied then, not whatever the product carries now.
 */
/**
 * Whether a price list should be offered at the till.
 *
 * The flag arrives from sync as the server serialised it, so it may be a
 * boolean, a 0/1 integer, or absent on rows written before the column existed.
 * Absent counts as active: withholding a price list the shop configured is the
 * worse failure of the two.
 */
/**
 * The state a queued document is in, for display.
 *
 * Older rows predate sync_status and only carry is_synced, so both have to be
 * consulted. Seven call sites were each spelling this out.
 */
const documentStatus = (doc: { sync_status?: string; is_synced?: number }): string =>
  doc.sync_status || (doc.is_synced ? 'synced' : 'pending');

/** One line of the sale being rung, before it becomes a document. */
interface CartItem {
  product: LocalProduct;
  quantity: number;
  discountValue?: number;
  priceListId?: string | null;
  /**
   * The price the cashier typed on this line, in the convention the screen shows prices in:
   * gross under tax-inclusive pricing, net otherwise. Present means the line is pinned — no
   * pricing rule, price list or quantity change may price it again — and the stored net is
   * derived from it by the calculator, never kept beside it, so the two cannot disagree.
   */
  typedPrice?: number;
}

/**
 * The cart as the stock arithmetic reads it, optionally against product rows
 * read fresh from Dexie rather than the ones the cart is holding.
 *
 * One function for the live figure on screen and the one the charge re-reads,
 * so the two cannot measure a cart differently.
 */
const stockLinesFor = (cart: CartItem[], fresh?: Array<LocalProduct | undefined>): StockLine[] =>
  cart.map((item, index) => {
    const product = fresh?.[index] ?? item.product;

    return {
      product_id: product.id,
      name: product.name,
      quantity: item.quantity,
      is_service: Number(product.is_service) === 1,
    };
  });

const isActivePriceList = (pl: LocalPriceList): boolean =>
  pl.is_active === undefined || Boolean(Number(pl.is_active));

const InvoiceItemRow = ({ item, t }: { item: any, t: any }) => {
  const [name, setName] = useState<string>(item.name || item.sku || item.product_id);
  const [sku, setSku] = useState<string | null>(item.sku ?? null);
  const [priceListName, setPriceListName] = useState<string | null>(null);

  useEffect(() => {
    if (item.name && item.sku) return;
    db.products.get(item.product_id).then(p => {
      if (!p) return;
      if (!item.name) setName(p.name);
      if (!item.sku) setSku(p.sku);
    });
  }, [item.product_id, item.name, item.sku]);

  useEffect(() => {
    const id = item.price_list_id;
    if (!id) return setPriceListName(null);
    if (id === ITEM_PRICE_LIST_NONE) return setPriceListName(t('linePriceListDetail'));
    db.priceLists.get(id).then(pl => setPriceListName(pl?.name ?? null));
  }, [item.price_list_id, t]);

  const quantity = Number(item.quantity) || 0;
  const unitPrice = Number(item.price) || 0;
  const discount = Number(item.discount_amount) || 0;
  const tax = Number(item.tax_amount) || 0;
  const gross = quantity * unitPrice;
  const lineTotal = Number.isFinite(item.total) ? Number(item.total) : gross - discount + tax;

  const listPrice = [item.list_price, item.base_price]
    .map(v => (v === null || v === undefined ? null : Number(v)))
    .find(v => v !== null && Number.isFinite(v) && Math.abs(v - unitPrice) > 0.0001) ?? null;

  const detail = (label: string, value: string, tone = 'text-zinc-500 dark:text-zinc-400') => (
    <span className={`text-[10px] font-sans ${tone}`}>{label}: {value}</span>
  );

  return (
    <div className="p-3.5 flex justify-between items-start gap-3 text-xs">
      <div className="flex flex-col gap-1 text-left min-w-0">
        <span className="font-bold text-zinc-800 dark:text-zinc-200">{name}</span>
        {sku && (
          <span className="text-[10px] font-mono text-zinc-500 dark:text-zinc-400">{sku}</span>
        )}
        <span className="text-[10px] text-zinc-500 dark:text-zinc-400 font-sans">
          {quantity} x {unitPrice.toFixed(2)}
        </span>
        <div className="flex flex-wrap gap-x-3 gap-y-0.5">
          {listPrice !== null && detail(t('listPriceLabel'), listPrice.toFixed(2))}
          {priceListName && detail(t('priceListLabel'), priceListName)}
          {discount > 0 && detail(t('discountLabel'), `-${discount.toFixed(2)}`, 'text-red-500 dark:text-red-400')}
          {tax > 0 && detail(
            item.tax_rate ? `ISV ${Number(item.tax_rate)}%` : t('taxLabel'),
            tax.toFixed(2),
          )}
        </div>
      </div>
      <div className="flex flex-col items-end gap-0.5 shrink-0">
        <span className="font-mono font-bold text-zinc-700 dark:text-zinc-300">
          {lineTotal.toFixed(2)}
        </span>
        {(discount > 0 || tax > 0) && (
          <span className="text-[10px] font-mono text-zinc-400 dark:text-zinc-500">
            {gross.toFixed(2)}
          </span>
        )}
      </div>
    </div>
  );
};

/**
 * How long a quote raised from the till stays valid. The register no longer
 * asks — the field was two taps on the checkout path for a value nobody
 * changed — so it is stated here rather than defaulted in state.
 */
const QUOTE_VALIDITY_DAYS = 15;

const isTauri = () => {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
};

let invoke: any = null;
if (isTauri()) {
  import('@tauri-apps/api/core').then((mod) => {
    invoke = mod.invoke;
  });
}

export default function DesktopPOS() {
  const navigate = useNavigate();
  
  // Theme state
  const [theme, setThemeState] = useState<Theme>(getTheme());

  const toggleTheme = () => {
    const next = theme === 'light' ? 'dark' : 'light';
    setTheme(next);
    setThemeState(next);
  };

  const { pullAllData, pushLocalInvoices, pushLocalQuotes, syncing: hookSyncing } = useSync();

  // Route protection & auth load
  const [currentUser, setCurrentUser] = useState<any>(null);
  const [activeStore, setActiveStore] = useState<any>(null);
  const [apiUrl, setApiUrl] = useState('http://localhost:8000');
  const [printerPort, setPrinterPort] = useState('');
  const [isOnline, setIsOnline] = useState(navigator.onLine);

  const getProductImageUrl = (product: LocalProduct, thumbnail = true) => {
    const image = product.images?.[0];
    const path = thumbnail ? (image?.thumb || image?.url) : (image?.url || image?.thumb);
    if (!path) return null;
    if (/^(https?:|data:|blob:)/i.test(path)) return path;
    return `${apiUrl.replace(/\/$/, '')}/${path.replace(/^\//, '')}`;
  };

  // Navigation tab: 'checkout' | 'products' | 'clients' | 'invoices' | 'quotes'
  const [activeTab, setActiveTab] = useState<'checkout' | 'products' | 'clients' | 'invoices' | 'quotes' | 'sync' | 'collect'>('checkout');

  // Checkout View States
  const [checkoutSearchInput, setCheckoutSearchInput] = useState('');
  const checkoutSearchRef = useRef<HTMLInputElement>(null);
  const [lastRemovedLine, setLastRemovedLine] = useState<CartItem | null>(null);
  const [checkoutSearch, setCheckoutSearch] = useState('');
  // discountValue's unit (percentage vs fixed amount) is a tenant-wide
  // setting (invoicesSettings.discount_type below), matching the web app —
  // the user picks the value, not the unit, per line.
  const [cart, setCart] = useState<CartItem[]>([]);

  // No client until a cashier names one. This used to seed a hardcoded 'c-1'
  // that exists in no tenant, so the reconciliation effect below fell through
  // to clients[0] — whichever client Dexie happened to hold first — and every
  // walk-in was billed to that account, at that account's price list.
  const [selectedClientId, setSelectedClientId] = useState('');
  // The name and RTN of a counter sale, typed in place of picking a record. The
  // sale is still billed to the anchor client; these belong to the document.
  const [typedClientName, setTypedClientName] = useState('');
  const [typedClientTaxId, setTypedClientTaxId] = useState('');
  // Whether a fresh sale has already been given the tenant's preselected
  // client. A sale keeps its client through resetCart, so preselection must not
  // be able to run a second time and put a repeat customer's cart back on the
  // counter account; cleared by clearCart, which is where a new sale starts.
  const preselectAppliedRef = useRef(false);


  const [billingSearchQuery, setBillingSearchQuery] = useState('');
  const [isBillingDropdownOpen, setIsBillingDropdownOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const cartMenuRef = useRef<HTMLDivElement>(null);
  const [cartMenuOpen, setCartMenuOpen] = useState(false);
  const priceListTouchedRef = useRef(false);
  const billingInputRef = useRef<HTMLInputElement>(null);

  /**
   * One sale, one local id.
   *
   * The id doubles as the `client_uuid` the sync sends, which the server keys
   * its replay on: a retry carrying an id it has already written gets that
   * first invoice back instead of a second one. Minting a fresh id per submit
   * defeated that, so a double-click on Charge booked the customer twice.
   * Held here until the cart is cleared, and guarded by checkoutInFlightRef so
   * the second click never reaches the network in the first place.
   */
  const saleKeyRef = useRef<string | null>(null);
  const checkoutInFlightRef = useRef(false);
  const [checkoutBusy, setCheckoutBusy] = useState(false);
  const [quantityDrafts, setQuantityDrafts] = useState<Record<string, string>>({});
  // What is in a line's price field while it is being typed, so the cart is only re-priced once
  // the cashier is done: a half-typed "1" out of "15.50" would otherwise price the line at 1.
  const [priceDrafts, setPriceDrafts] = useState<Record<string, string>>({});

  const nextSaleKey = () => {
    if (!saleKeyRef.current) {
      saleKeyRef.current = 'inv-' + Date.now() + '-' + Math.random().toString(36).substring(2, 9);
    }
    return saleKeyRef.current;
  };
  const [paymentMethod, setPaymentMethod] = useState<string>('');
  // When the customer pays, which the tender cannot say: the server's payment
  // methods carry no `credit`, so the term is its own choice on the sale.
  const [paymentType, setPaymentType] = useState<PaymentType>(CASH);
  const [creditDays, setCreditDays] = useState<number | null>(null);
  // What the sale being edited was rung as: the issue date the push keeps, and
  // the term it carried before this user's own rights were applied to it.
  const [editedDocument, setEditedDocument] = useState<{ created_at: string; payment_type: PaymentType } | null>(null);
  const [checkoutAccountId, setCheckoutAccountId] = useState('');

  // The accounts this terminal posts takings to, fixed at login. A register
  // that could repoint its drawer mid-shift would split one day's takings
  // across accounts with nothing on the sale saying which was in force.
  const [paymentAccounts, setPaymentAccounts] = useState<PaymentBindings>({});

  const heldRegister = useLiveQuery(async () => (await db.syncState.get('cashSession'))?.value ?? null, [], null) as HeldRegister | null;
  const registerWaiver = useLiveQuery(async () => (await db.syncState.get('registerWaiver'))?.value ?? null, [], null) as RegisterWaiver | null;
  const cashRegister: RegisterSession | null = heldRegister ?? registerWaiver?.session ?? null;
  const [closingRegister, setClosingRegister] = useState<HeldRegister | null>(null);
  const [cashTendered, setCashTendered] = useState('');
  const [sellerId, setSellerId] = useState('');

  // App Configurations & Price Lists
  const appConfig = useLiveQuery(async () => (await db.syncState.get('config'))?.value ?? null);
  const heldPermissions = useMemo(() => readPermissions(appConfig, currentUser), [appConfig, currentUser]);
  const permissionsKnown = heldPermissions.known;
  const canCollect = mayTakePayment(heldPermissions);
  const canSellHere = mayCreateInvoice(heldPermissions);
  const canQuoteHere = mayCreateQuote(heldPermissions);
  const canSellBelowCost = maySellBelowCost(heldPermissions);
  // Which store the stored configuration — and so the permission array in it — was pulled for.
  const configStoreId = useLiveQuery(async () => (await db.syncState.get('config_store_id'))?.value ?? null, [], undefined);
  // The store the rights on hand were resolved for, against the store being sold in. Every
  // right is held per store, so anything a right alone cannot settle is asked of this.
  const permissionScope = useMemo(() => ({
    permissionsStoreId: configStoreId,
    activeStoreId: activeStore?.id ?? null,
  }), [configStoreId, activeStore?.id]);
  // Whether this cashier may type a line price, for the store this terminal is selling in.
  // The sale and the quote are separate rights on the server (`TypedPrices::INVOICES` and
  // `::QUOTES`) and this cart becomes either document, so the field is offered to a holder of
  // either and a pinned line is refused per document, where the document is known.
  const mayTypeSalePrice = mayTypePrice(heldPermissions, permissionScope);
  const mayTypeQuotedPrice = mayTypeQuotePrice(heldPermissions, permissionScope);
  const priceEditingOffered = mayTypeSalePrice || mayTypeQuotedPrice;
  /**
   * The sale type this document is. Null is the system invoice type, which is
   * what every sale this terminal rang used to be.
   */
  const [invoiceTypeId, setInvoiceTypeId] = useState<string | null>(null);

  // The sale types this user may raise, and the one this sale is. The server
  // already filtered the list by `documents.<code>:create` for the store the
  // configuration was pulled for; it is filtered again here because the rights
  // are re-read on every sync and a type withdrawn mid-shift is refused
  // `rejected` at the push, with the receipt already printed (gap A4).
  const invoiceTypes = useMemo(() => readInvoiceTypes(appConfig), [appConfig]);
  const sellableTypes = sellableInvoiceTypes(invoiceTypes, heldPermissions, permissionScope);
  const saleType = chosenInvoiceType(invoiceTypes, invoiceTypeId, heldPermissions, permissionScope);

  const [selectedPriceListId, setSelectedPriceListId] = useState<string>('');
  const priceLists = useLiveQuery(() => db.priceLists.toArray()) || [];
  const priceListProducts = useLiveQuery(
    () => overridesForStore(activeStore?.id ?? null),
    [activeStore?.id],
  ) || [];
  const pricingRules = useLiveQuery(() => db.pricingRules.toArray()) || [];

  // Products View States
  const [prodSearchInput, setProdSearchInput] = useState('');
  const [prodSearchQuery, setProdSearchQuery] = useState('');
  const [prodSelectedCategory, setProdSelectedCategory] = useState('');
  const [selectedProductDetails, setSelectedProductDetails] = useState<LocalProduct | null>(null);

  // Clients View States
  const [clientSearchInput, setClientSearchInput] = useState('');
  const [clientSearchQuery, setClientSearchQuery] = useState('');

  // Debounce search inputs to optimize queries on 8k+ catalog items
  useEffect(() => {
    const handler = setTimeout(() => {
      setCheckoutSearch(checkoutSearchInput);
    }, 220);
    return () => clearTimeout(handler);
  }, [checkoutSearchInput]);

  useEffect(() => {
    const handler = setTimeout(() => {
      setProdSearchQuery(prodSearchInput);
    }, 220);
    return () => clearTimeout(handler);
  }, [prodSearchInput]);

  useEffect(() => {
    const handler = setTimeout(() => {
      setClientSearchQuery(clientSearchInput);
    }, 220);
    return () => clearTimeout(handler);
  }, [clientSearchInput]);  

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsBillingDropdownOpen(false);
      }
    }
    if (isBillingDropdownOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isBillingDropdownOpen]);

  useEffect(() => {
    if (!cartMenuOpen) return;
    function handlePointerDown(event: MouseEvent) {
      if (cartMenuRef.current && !cartMenuRef.current.contains(event.target as Node)) {
        setCartMenuOpen(false);
      }
    }
    function handleEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') setCartMenuOpen(false);
    }
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [cartMenuOpen]);

  useEffect(() => {
    if (isBillingDropdownOpen && billingInputRef.current) {
      const timer = setTimeout(() => {
        billingInputRef.current?.focus();
      }, 50);
      return () => clearTimeout(timer);
    }
  }, [isBillingDropdownOpen]);

  // Modals & Panels
  const [showNewClientModal, setShowNewClientModal] = useState(false);
  const [showSettingsDrawer, setShowSettingsDrawer] = useState(false);
  const [showRebindPanel, setShowRebindPanel] = useState(false);
  const [rebindAccounts, setRebindAccounts] = useState<PaymentBindings>({});
  const [showSuccessModal, setShowSuccessModal] = useState(false);
  const [lastPrintedReceipt, setLastPrintedReceipt] = useState('');
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  const [showResetConfirm, setShowResetConfirm] = useState(false);
  
  // Client Form State
  const [clientName, setClientName] = useState('');
  const [clientPhone, setClientPhone] = useState('');
  const [clientEmail, setClientEmail] = useState('');
  const [clientIdent, setClientIdent] = useState('');
  const [clientStreet, setClientStreet] = useState('');
  const [clientCity, setClientCity] = useState('');

  // UI Toast State
  const [toast, setToast] = useState<{ message: string, type: 'success' | 'error' } | null>(null);

  // Show / Edit Drawer States
  const [selectedClientDetails, setSelectedClientDetails] = useState<LocalClient | null>(null);
  const [editingClient, setEditingClient] = useState<LocalClient | null>(null);
  const [selectedInvoiceDetails, setSelectedInvoiceDetails] = useState<PendingInvoice | null>(null);
  const [editingInvoiceId, setEditingInvoiceId] = useState<string | null>(null);
  const [retryingInvoiceId, setRetryingInvoiceId] = useState<string | null>(null);

  /**
   * The sale in progress, kept across a restart.
   *
   * The cart used to live only in React state, so a reload, a crash or an
   * update lost a basket that had already been rung up in front of the
   * customer. Written on every change once the first restore has run —
   * cartRestoredRef stops the empty initial render from erasing what is
   * stored before it has been read back.
   */
  const cartRestoredRef = useRef(false);
  const [cartRestored, setCartRestored] = useState(false);
  const [invoiceSearchQuery, setInvoiceSearchQuery] = useState('');
  const [invoicePendingDelete, setInvoicePendingDelete] = useState<PendingInvoice | null>(null);
  const [selectedQuoteDetails, setSelectedQuoteDetails] = useState<LocalQuote | null>(null);
  const [editingQuote, setEditingQuote] = useState<LocalQuote | null>(null);

  /**
   * The tags this document carries. They price it — a pricing rule may be
   * conditioned on `invoice.tags` — so they are part of the sale and not a
   * label on it, and they travel through every restore of the cart.
   */
  const [saleTags, setSaleTags] = useState<string[]>([]);

  // Quote States
  const [quoteNotes, setQuoteNotes] = useState('');

  // Edit Client States
  const [editClientName, setEditClientName] = useState('');
  const [editClientPhone, setEditClientPhone] = useState('');
  const [editClientEmail, setEditClientEmail] = useState('');
  const [editClientIdent, setEditClientIdent] = useState('');
  const [editClientPriceListId, setEditClientPriceListId] = useState<string | null>(null);

  // Edit Quote States
  const [editQuoteNotes, setEditQuoteNotes] = useState('');
  const [editQuoteValidityDays, setEditQuoteValidityDays] = useState(15);

  // Live Queries from Dexie Local Database
  const categories = useLiveQuery(() => db.categories.toArray()) || [];
  const taxRates = useLiveQuery(() => db['tax-rates'].toArray()) || [];
  const clients = useLiveQuery(() => db.clients.toArray()) || [];
  const clientsById = useMemo(() => new Map(clients.map(c => [c.id, c])), [clients]);
  // The two clients the feed already flags. The anchor is who a counter sale is
  // billed to; without one the typed-name option is not offered at all, exactly
  // as the web withholds it when the tenant has no such client.
  const anchorClient = anchorClientOf(clients);
  const preselectedClientId = preselectedClientOf(clients)?.id ?? null;
  const isCounterSale = anchorClient !== null && selectedClientId === anchorClient.id;
  const typedClient = isCounterSale ? typedClientFields(typedClientName, typedClientTaxId) : {};
  const heldCarts = useLiveQuery(async () => (await db.syncState.get('heldCarts'))?.value ?? [], [], []) as any[];
  const filteredBillingClients = useLiveQuery(async () => {
    const list = await searchClients(billingSearchQuery, 50);
    const selectedClient = selectedClientId ? await db.clients.get(selectedClientId) : null;
    if (selectedClient && !list.some(c => c.id === selectedClient.id)) {
      list.unshift(selectedClient);
    }
    return list;
  }, [billingSearchQuery, selectedClientId]) || [];
  const quotesList = useLiveQuery(() => recentQuotes(100)) || [];

  /**
   * What the store can part with, for the products in the cart.
   *
   * Three figures, read live so a line can say it is short while the cart is
   * being built rather than only once the customer has been quoted a total:
   * the store's own quantity, the units another document has reserved
   * (`stock.ts`), and what this terminal has rung and not yet pushed.
   */
  const cartStock = useLiveQuery(async () => {
    const ids = cart.filter(item => Number(item.product.is_service) !== 1).map(item => item.product.id);
    if (ids.length === 0) return new Map<string, StockLevel>();

    const [stocked, unsynced] = await Promise.all([
      db.products.bulkGet(ids),
      db.pendingInvoices.where('is_synced').equals(0).toArray(),
    ]);

    const committed = new Map<string, number>();
    unsynced.filter(invoice => invoice.id !== editingInvoiceId).forEach(invoice => {
      invoice.items.forEach(item => committed.set(item.product_id, (committed.get(item.product_id) || 0) + item.quantity));
    });

    const levels = new Map<string, StockLevel>();
    ids.forEach((id, index) => {
      levels.set(id, {
        onHand: Number(stocked[index]?.quantity || 0),
        reserved: productReserved(stocked[index]),
        committed: committed.get(id) || 0,
      });
    });
    return levels;
  }, [cart.map(item => `${item.product.id}:${item.quantity}`).join(','), editingInvoiceId], new Map<string, StockLevel>());

  const lineAvailableStock = (item: CartItem): number | null => {
    if (!takesStockAtCreation(saleType)) return null;
    if (Number(item.product.is_service) === 1) return null;
    const level = cartStock.get(item.product.id);
    return level ? lineStock(level).sellable : null;
  };

  // The lines the store cannot cover, split by what makes them short. A line
  // past the store's own quantity is refused — that is the figure the push
  // checks too. A line short only because another document has the units
  // reserved is asked about at the charge: the reservation is as old as the
  // last sync and is released on the server without this terminal hearing, so
  // refusing on it would refuse sales there is no reason to refuse.
  //
  // A type that does not move stock as it is created is not measured against
  // it at all: `validateInvoiceData` validates stock only for one that does,
  // and the web leaves it to a later step, so refusing here would refuse at
  // the counter sales both sides take.
  const cartShortfalls = takesStockAtCreation(saleType)
    ? stockShortfalls(stockLinesFor(cart), cartStock)
    : [];
  const overstockedLines = refusingShortfalls(cartShortfalls);
  const reservedLines = reservedShortfalls(cartShortfalls);

  useEffect(() => {
    if (cartRestoredRef.current) return;
    const cartOwnerId = currentUser?.id;
    if (!cartOwnerId) return;

    (async () => {
      try {
        const stored = (await db.syncState.get('activeCart'))?.value as any;
        if (!stored || !Array.isArray(stored.cart) || stored.cart.length === 0) return;
        if (stored.userId !== cartOwnerId) {
          await db.syncState.delete('activeCart');
          return;
        }

        const fresh = await db.products.bulkGet(stored.cart.map((line: any) => line?.product?.id).filter(Boolean));
        const byId = new Map(fresh.filter(Boolean).map(product => [product!.id, product!]));
        const lines: CartItem[] = stored.cart
          .filter((line: any) => line?.product?.id && byId.has(line.product.id) && Number(line.quantity) > 0)
          .map((line: any) => ({
            product: byId.get(line.product.id)!,
            quantity: Number(line.quantity),
            discountValue: typeof line.discountValue === 'number' ? line.discountValue : undefined,
            priceListId: typeof line.priceListId === 'string' ? line.priceListId : null,
            typedPrice: typeof line.typedPrice === 'number' ? line.typedPrice : undefined,
          }));
        if (lines.length === 0) return;

        setCart(lines);
        if (typeof stored.clientId === 'string') setSelectedClientId(stored.clientId);
        if (typeof stored.clientName === 'string') setTypedClientName(stored.clientName);
        if (typeof stored.clientTaxId === 'string') setTypedClientTaxId(stored.clientTaxId);
        if (typeof stored.priceListId === 'string') setSelectedPriceListId(stored.priceListId);
        if (stored.priceListTouched) priceListTouchedRef.current = true;
        setSaleTags(documentTags(stored.tags));
        if (typeof stored.invoiceTypeId === 'string') setInvoiceTypeId(stored.invoiceTypeId);
        if (typeof stored.editingInvoiceId === 'string') setEditingInvoiceId(stored.editingInvoiceId);
        if (typeof stored.saleKey === 'string') saleKeyRef.current = stored.saleKey;
      } finally {
        cartRestoredRef.current = true;
        setCartRestored(true);
      }
    })();
  }, [currentUser?.id]);

  /**
   * Start a fresh sale on the client the tenant preselects, as the web create
   * page does (`TenantClientService::getPreselectedClient()`).
   *
   * Once per sale, and never over a client already in place. A previous attempt
   * at defaulting the client re-applied it after every submit, so each
   * consecutive sale to the same repeat customer was silently re-priced and
   * re-recorded against the counter account; resetCart deliberately keeps the
   * client for that reason, and this keeps out of its way. A restored cart
   * brings its own client, so this waits for the restore to finish rather than
   * racing it.
   */
  useEffect(() => {
    if (!cartRestored || preselectAppliedRef.current) return;
    if (selectedClientId !== '' || !preselectedClientId) return;

    preselectAppliedRef.current = true;
    setSelectedClientId(preselectedClientId);
  }, [cartRestored, preselectedClientId, selectedClientId]);

  /**
   * A typed name belongs to a counter sale and to nothing else.
   *
   * Picking a real client is how the web clears a name typed earlier
   * (`DocumentClient::apply()` drops both keys when the name is blank), so the
   * fields are emptied rather than left to reappear on the next counter sale.
   */
  useEffect(() => {
    if (isCounterSale) return;
    setTypedClientName('');
    setTypedClientTaxId('');
  }, [isCounterSale]);

  useEffect(() => {
    if (!cartRestoredRef.current) return;
    const cartOwnerId = currentUser?.id;
    if (!cartOwnerId) return;
    if (cart.length === 0) {
      db.syncState.delete('activeCart');
      return;
    }
    db.syncState.put({
      key: 'activeCart',
      value: {
        userId: cartOwnerId,
        cart,
        clientId: selectedClientId,
        clientName: typedClientName,
        clientTaxId: typedClientTaxId,
        priceListId: selectedPriceListId,
        priceListTouched: priceListTouchedRef.current,
        invoiceTypeId,
        tags: saleTags,
        editingInvoiceId,
        saleKey: saleKeyRef.current,
      },
    });
  }, [cart, selectedClientId, typedClientName, typedClientTaxId, selectedPriceListId, invoiceTypeId, saleTags, editingInvoiceId, currentUser?.id]);

  /**
   * Keep the chosen client pointing at a record that still exists.
   *
   * A client created offline is followed to its server id once the sync maps
   * it. Anything else that no longer resolves is dropped back to no selection
   * rather than substituted: picking a stand-in here is what put walk-in sales
   * on a named trade account. Dropping it says so, because a sale half-rung
   * against a client that has since gone only reports a disabled Cobrar button.
   */
  useEffect(() => {
    if (clients.length === 0 || selectedClientId === '') return;
    if (clients.some(c => c.id === selectedClientId)) return;

    if (selectedClientId.startsWith('c-local-')) {
      db.syncState.get(`clientMapping:${selectedClientId}`).then(record => {
        if (typeof record?.value === 'string') setSelectedClientId(current => current === selectedClientId ? record.value : current);
      });
      return;
    }

    setSelectedClientId('');
    setToast({ message: t('billingClientWithdrawn'), type: 'error' });
  }, [clients, selectedClientId]);

  const catalogStoreId = useLiveQuery(async () => (await db.syncState.get('last_sync_store_id'))?.value ?? null, [], undefined);
  const catalogIsForAnotherStore = Boolean(activeStore?.id) && catalogStoreId !== undefined && catalogBelongsToAnotherStore(catalogStoreId, activeStore.id);

  // Stock and store prices on the terminal belong to the store they were pulled for, so a
  // store change re-pulls the catalogue at once instead of selling against another store's stock.
  useEffect(() => {
    if (!isOnline || !activeStore?.id || !catalogIsForAnotherStore) return;
    pullAllData(activeStore.id);
  }, [isOnline, activeStore?.id, catalogIsForAnotherStore]);

  // Background Automatic Sync (runs every 3 minutes if online)
  useEffect(() => {
    if (!isOnline) return;

    const sweep = () =>
      Promise.all([pushLocalInvoices(), pushLocalQuotes()]).then(([invoiceRes, quoteRes]) => {
        if (invoiceRes.count > 0 || quoteRes.count > 0) {
          setToast({ message: t('autoSyncDocumentsSuccess', { invoices: invoiceRes.count, quotes: quoteRes.count }), type: 'success' });
        }
        if (activeStore?.id) pullAllData(activeStore.id);
      }).catch(err => console.error('Auto-sync error:', err));

    // Run initial sync after a short delay on mount
    const initialTimeout = setTimeout(sweep, 15000); // 15 seconds after mount

    const interval = setInterval(() => {
      if (!isOnline) return;
      sweep();
    }, 3 * 60 * 1000); // Every 3 minutes

    const unregister = registerTrigger('sweep', sweep);

    return () => {
      clearTimeout(initialTimeout);
      clearInterval(interval);
      unregister();
    };
  }, [isOnline, activeStore?.id]);

  const completedInvoices = useLiveQuery(async () => {
    const term = invoiceSearchQuery.trim().toLowerCase();
    if (!term) return recentInvoices(100);

    const matches: PendingInvoice[] = [];
    await db.pendingInvoices.orderBy('created_at').reverse()
      .until(() => matches.length >= 100)
      .each(invoice => {
        const reference = (invoice.invoice_number || invoice.id).toLowerCase();
        const client = clientsById.get(invoice.client_id)?.name?.toLowerCase() ?? '';
        if (reference.includes(term) || client.includes(term) || invoice.total.toFixed(2).includes(term)) {
          matches.push(invoice);
        }
      });
    return matches;
  }, [invoiceSearchQuery, clientsById]) || [];

  const syncDocuments = useLiveQuery(() => recentInvoices(200)) || [];
  const syncQuotes = useLiveQuery(() => recentQuotes(200)) || [];

  const queueSummary = useMemo(() => {
    const all = [...syncDocuments, ...syncQuotes];
    const unsent = all.filter(d => documentStatus(d) !== 'synced').length;
    const blocked = all.filter(d => documentStatus(d) === 'blocked').length;
    return { unsent, blocked };
  }, [syncDocuments, syncQuotes]);

  // Reactive clients query (Optimized for 10k+ registry cards)
  const clientsList = useLiveQuery(
    () => searchClients(clientSearchQuery, 100),
    [clientSearchQuery],
  ) || [];


  const checkoutSearchResult = useLiveQuery(
    () => searchProducts({ term: checkoutSearch, activeOnly: true, limit: 100 }),
    [checkoutSearch],
  );
  const checkoutProducts = checkoutSearchResult?.products || [];

  const productsSearchResult = useLiveQuery(
    () => searchProducts({
      term: prodSearchQuery,
      categoryId: prodSelectedCategory || null,
      limit: 100,
    }),
    [prodSearchQuery, prodSelectedCategory],
  );
  const productsList = productsSearchResult?.products || [];

  // Keep an open product detail panel in sync with background inventory
  // updates instead of retaining the snapshot captured when it was opened.
  useEffect(() => {
    if (!selectedProductDetails) return;
    const refreshedProduct = productsList.find(product => product.id === selectedProductDetails.id);
    if (refreshedProduct && refreshedProduct !== selectedProductDetails) {
      setSelectedProductDetails(refreshedProduct);
    }
  }, [productsList, selectedProductDetails?.id]);

  // DB counts and sync info for stats
  const dbCounts = useLiveQuery(async () => {
    const productsCount = await db.products.count();
    const clientsCount = await db.clients.count();
    const pendingCount = await db.pendingInvoices.where('is_synced').equals(0).count();
    const pendingQuoteCount = await db.quotes.where('is_synced').equals(0).count();
    const priceListsCount = await db.priceLists.count();
    const priceListProductsCount = await db.priceListProducts.count();
    
    const lastSyncTimestampRecord = await db.syncState.get('last_sync_timestamp');
    const lastSyncStatusRecord = await db.syncState.get('last_sync_status');
    const lastSyncErrorRecord = await db.syncState.get('last_sync_error');

    return { 
      productsCount, 
      clientsCount, 
      pendingCount,
      pendingQuoteCount,
      priceListsCount,
      priceListProductsCount,
      lastSyncTimestamp: lastSyncTimestampRecord?.value,
      lastSyncStatus: lastSyncStatusRecord?.value,
      lastSyncError: lastSyncErrorRecord?.value
    };
  }) || { 
    productsCount: 0, 
    clientsCount: 0, 
    pendingCount: 0,
    pendingQuoteCount: 0,
    priceListsCount: 0,
    priceListProductsCount: 0,
    lastSyncTimestamp: undefined,
    lastSyncStatus: undefined,
    lastSyncError: undefined
  };

  /**
   * Whether the terminal is reaching its own server, not merely a network.
   *
   * navigator.onLine only reports that an interface is up, so a till pointed
   * at a dead server address kept showing a green "Online" while nothing it
   * sent arrived. The last sync's verdict is the closest honest answer the
   * terminal already has.
   */
  const serverUnreachable = isOnline && (dbCounts.lastSyncStatus === 'failed' || dbCounts.lastSyncStatus === 'partial');

  // Toast auto-clear
  useEffect(() => {
    if (toast) {
      const timer = setTimeout(() => setToast(null), toast.type === 'error' ? 8000 : 4000);
      return () => clearTimeout(timer);
    }
  }, [toast]);

  // Load configuration and user details
  useEffect(() => {
    const loadAuth = async () => {
      const tokenRecord = await db.syncState.get('token');
      if (!tokenRecord?.value) {
        navigate('/');
        return;
      }

      const userRecord = await db.syncState.get('user');
      const storeRecord = await db.syncState.get('store');
      const apiUrlRecord = await db.syncState.get('apiUrl');
      const printerPortRecord = await db.syncState.get('printerPort');
      const configRecord = await db.syncState.get('config');
      const accountsRecord = await db.syncState.get('paymentAccounts');
      const sessionRecord = await db.syncState.get('cashSession');
      const waiverRecord = await db.syncState.get('registerWaiver');
      const storedPayments = readPaymentConfiguration(configRecord?.value?.payments);

      // A terminal that was never bound, or whose register is not this user's, finishes setup before it can sell.
      const binding = terminalReady({
        config: configRecord?.value,
        storeId: storeRecord?.value?.id,
        userId: userRecord?.value?.id,
        held: sessionRecord?.value,
        waiver: waiverRecord?.value,
        paymentConfig: storedPayments,
        hasCashBinding: hasCashBinding(storedPayments, accountsRecord?.value || {}),
      });
      if (!binding.ready) {
        navigate('/');
        return;
      }
      setPaymentAccounts(accountsRecord?.value || {});

      if (userRecord?.value) setCurrentUser(userRecord.value);
      if (storeRecord?.value) setActiveStore(storeRecord.value);
      if (apiUrlRecord?.value) setApiUrl(apiUrlRecord.value);
      if (printerPortRecord?.value) setPrinterPort(printerPortRecord.value);
    };

    loadAuth();

    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [navigate]);

  // Auto-resolve Client Price List
  //
  // A list the cashier picked for this sale outranks the one the client is
  // linked to: switching to a client with no list used to blank their choice,
  // silently repricing the whole cart back to base.
  useEffect(() => {
    if (!selectedClientId || priceListTouchedRef.current) return;
    db.clients.get(selectedClientId).then(client => {
      setSelectedPriceListId(client?.price_list_id || '');
    });
  }, [selectedClientId]);

  // Pricing Helpers
  //
  // Everything a calculator needs except the products themselves is the same
  // for every line on the screen, so it is built once here rather than inside
  // getPricingCalculatorForProducts. That factory runs per product card, and
  // rebuilding these meant re-deriving the price-list overrides — a table with
  // one row per product per list — a hundred times over to price one grid.
  const categoriesMap = useMemo(
    () => new Map(categories.map(c => [c.id, c])),
    [categories],
  );

  // Grouped in a single pass. Filtering the whole override table once per price
  // list turned a 200k-row table into 1.2M comparisons for every calculator.
  const overridesByPriceList = useMemo(() => {
    const grouped = new Map<string, Array<{ product_id: string; store_id: string | null; price: number }>>();
    priceListProducts.forEach(plp => {
      const bucket = grouped.get(plp.price_list_id);
      const override = {
        product_id: plp.product_id,
        store_id: plp.store_id || null,
        price: plp.price,
      };
      if (bucket) bucket.push(override);
      else grouped.set(plp.price_list_id, [override]);
    });
    return grouped;
  }, [priceListProducts]);

  const priceListsMap = useMemo(() => {
    const map = new Map();
    priceLists.forEach(pl => {
      map.set(pl.id, {
        id: pl.id,
        name: pl.name,
        is_active: pl.is_active === 1 || pl.is_active === true,
        is_default: pl.is_default === 1 || pl.is_default === true,
        overrides: overridesByPriceList.get(pl.id) || [],
      });
    });
    return map;
  }, [priceLists, overridesByPriceList]);

  const clientsMap = useMemo(() => {
    const map = new Map();
    clients.forEach(c => {
      map.set(c.id, {
        id: c.id,
        name: c.name,
        type: c.type || null,
        tags: c.tags || [],
        price_list_id: c.price_list_id,
      });
    });
    return map;
  }, [clients]);

  const taxRatesMap = useMemo(() => {
    const map = new Map();
    taxRates.forEach(tr => {
      map.set(tr.id, {
        id: tr.id,
        name: tr.name,
        calculation_type: tr.calculation_type || 'percentage',
        tax_rate: tr.tax_rate ?? tr.rate ?? 0,
        compound: tr.compound === 1 || tr.compound === true,
        is_default: tr.is_default === 1 || tr.is_default === true,
        rules: tr.rules || null,
      });
    });
    return map;
  }, [taxRates]);

  const mappedRules = useMemo(
    () => pricingRules.map(r => ({
      id: r.id,
      name: r.name,
      rule_type: r.rule_type,
      value: r.value,
      conditions: r.conditions || null,
      priority: r.priority || 0,
      is_stackable: r.is_stackable === 1 || r.is_stackable === true,
      valid_from: r.valid_from || null,
      valid_to: r.valid_to || null,
      is_active: r.is_active === 1 || r.is_active === true,
    })),
    [pricingRules],
  );

  // Whether the prices this terminal shows carry their tax, which is the tenant's own setting
  // and never inferred: it decides what a typed price means and how a line's tax is computed.
  const taxInclusivePricing: boolean = appConfig?.accounting?.tax_inclusive_pricing ?? false;

  const calculatorSettings = useMemo(() => {
    const invoicesSettings = appConfig?.module_settings?.invoices || appConfig?.invoices || {};
    return {
      tax_inclusive_pricing: taxInclusivePricing,
      discount_enabled: invoicesSettings.discount_enabled ?? true,
      discount_applies_to: invoicesSettings.discount_applies_to ?? 'listing_price',
      current_store_id: activeStore?.id || null,
      can_deep_discount: mayDeepDiscount(heldPermissions),
      can_sell_below_cost: canSellBelowCost,
    };
  }, [appConfig, activeStore, heldPermissions, canSellBelowCost, taxInclusivePricing]);

  const getPricingCalculatorForProducts = (productsList: LocalProduct[]) => {
    const productsMap = new Map();
    productsList.forEach(p => {
      const cat = p.category_id ? categoriesMap.get(p.category_id) : null;
      productsMap.set(p.id, {
        id: p.id,
        sku: p.sku || '',
        name: p.name,
        base_price: p.base_price,
        base_cost: p.base_cost || 0,
        tax_rate_id: p.tax_rate_id,
        category: cat ? { id: cat.id, name: cat.name } : null,
        tags: p.tags || [],
        attributes: p.attributes || {},
        stores: p.stores || [],
      });
    });

    return new OfflinePricingCalculator(
      productsMap,
      clientsMap,
      priceListsMap,
      mappedRules as any,
      taxRatesMap,
      calculatorSettings
    );
  };

  /**
   * The price a product card and a cart line show, as the invoice will charge it.
   *
   * The last argument must track what preview() derives for the checkout
   * payload — `('price_list_id' in payload) && invoicePriceList === null` —
   * because the payload always carries the key. Passing a hardcoded false
   * here let the card fall through to the client's own price list while the
   * cart did not, so the shelf price and the invoice total disagreed by
   * exactly that list's discount.
   */
  const getProductDisplayPrice = (product: LocalProduct) => {
    const calc = getPricingCalculatorForProducts([product]);
    const client = clients.find(c => c.id === selectedClientId) || null;
    const invoicePriceList = selectedPriceListId ? (priceLists.find(pl => pl.id === selectedPriceListId) || null) : null;
    
    const cat = product.category_id ? categories.find(c => c.id === product.category_id) : null;
    const cachedProd = {
      id: product.id,
      sku: product.sku || '',
      name: product.name,
      base_price: product.base_price,
      base_cost: product.base_cost || 0,
      tax_rate_id: product.tax_rate_id,
      category: cat ? { id: cat.id, name: cat.name } : null,
      tags: product.tags || [],
      attributes: product.attributes || {},
      stores: product.stores || [],
    };
    
    const cachedClient = client ? {
      id: client.id,
      name: client.name,
      type: client.type || null,
      tags: client.tags || [],
      price_list_id: client.price_list_id,
    } : null;

    const cachedInvoicePriceList = invoicePriceList ? {
      id: invoicePriceList.id,
      name: invoicePriceList.name,
      is_active: invoicePriceList.is_active === 1 || invoicePriceList.is_active === true,
      is_default: invoicePriceList.is_default === 1 || invoicePriceList.is_default === true,
      overrides: priceListProducts
        .filter(plp => plp.price_list_id === invoicePriceList.id)
        .map(plp => ({
          product_id: plp.product_id,
          store_id: plp.store_id || null,
          price: plp.price,
        })),
    } : null;

    const resolved = calc.resolveProductPrice(cachedProd, cachedClient, cachedInvoicePriceList, cachedInvoicePriceList === null);

    let price = resolved.unit_price;
    if (taxInclusivePricing) {
      const rate = getTaxRate(product.tax_rate_id);
      price = price * (1 + rate / 100);
    }
    return price;
  };

  /**
   * What a cart row shows, taken from the line the calculator actually settled.
   *
   * The row used to price itself through getProductDisplayPrice, which knows
   * only the invoice's price list — not the row's own list, its discount, or any
   * pricing rule. The totals beneath came from the calculator, which knows all
   * three, so a line carrying any of them displayed one figure and was charged
   * another, and the rows stopped summing to the total printed under them.
   */
  const cartLineFigures = (item: CartItem): { unitPrice: number; lineTotal: number } => {
    const computed = totals.items?.find((line: any) => line.product_id === item.product.id);

    if (!computed) {
      const fallback = getProductDisplayPrice(item.product);
      return { unitPrice: fallback, lineTotal: fallback * item.quantity };
    }

    const unitPrice = typedPriceShown(
      Number(computed.unit_price ?? 0),
      { type: computed.tax_rate_type ?? null, value: computed.tax_rate_value ?? null },
      taxInclusivePricing,
    );

    return { unitPrice, lineTotal: Number(computed.total ?? 0) };
  };

  /**
   * The figure the line's price field holds: what the cashier typed, else the engine's price in
   * the convention they would type it in. The typed figure is shown back as typed rather than
   * grossed up again from the stored net, which rounds up and would read a hundredth of a cent
   * above the price the customer was quoted.
   */
  const linePriceField = (item: CartItem): number =>
    item.typedPrice ?? cartLineFigures(item).unitPrice;

  const getProductGeneralDisplayPrice = (product: LocalProduct) => {
    let price = product.base_price;
    if (taxInclusivePricing) {
      const rate = getTaxRate(product.tax_rate_id);
      price = price * (1 + rate / 100);
    }
    return price;
  };

  const getProductPriceListPrices = (product: LocalProduct) => {
    const listPrices: Array<{ id: string; name: string; price: number; basePrice: number }> = [];

    const defaultRate = getTaxRate(product.tax_rate_id);
    const defaultPrice = product.base_price * (taxInclusivePricing ? (1 + defaultRate / 100) : 1);
    listPrices.push({ id: 'base', name: t('basePriceLabel') || 'Precio Venta', price: defaultPrice, basePrice: product.base_price });

    const calc = getPricingCalculatorForProducts([product]);
    const cat = product.category_id ? categoriesMap.get(product.category_id) : null;
    const cachedProd = {
      id: product.id,
      sku: product.sku || '',
      name: product.name,
      base_price: product.base_price,
      base_cost: product.base_cost || 0,
      tax_rate_id: product.tax_rate_id,
      category: cat ? { id: cat.id, name: cat.name } : null,
      tags: product.tags || [],
      attributes: product.attributes || {},
      stores: product.stores || [],
    };

    priceLists.forEach(pl => {
      const cachedPL = priceListsMap.get(pl.id);

      const resolved = calc.resolveProductPrice(cachedProd, null, cachedPL, true);
      const price = resolved.unit_price;
      const displayPrice = price * (taxInclusivePricing ? (1 + defaultRate / 100) : 1);
      listPrices.push({ id: pl.id, name: pl.name, price: displayPrice, basePrice: price });
    });

    return listPrices;
  };

  // Helpers to resolve descriptors
  const getTaxRate = (taxRateId: string | null) => {
    if (!taxRateId) return 0;
    const rate = taxRates.find(r => r.id === taxRateId);
    return rate ? (rate.tax_rate ?? rate.rate ?? 0) : 0;
  };


  const getCategoryName = (categoryId: string | null) => {
    if (!categoryId) return 'Uncategorized';
    const cat = categories.find(c => c.id === categoryId);
    return cat ? cat.name : 'Unknown';
  };

  const getClientName = (clientId: string) => {
    const client = clients.find(c => c.id === clientId);
    return client ? client.name : t('receiptWalkInCustomer');
  };

  /**
   * What a stored document is listed under: the name typed on it, else the
   * client it is billed to (`DocumentClient::displayName()`). A counter sale
   * listed under the anchor account reads as a dozen sales to one customer.
   */
  const documentName = (document: { client_id: string; client_name?: string | null }) =>
    documentClientName(document, getClientName(document.client_id)) ?? t('receiptWalkInCustomer');

  // Discount configuration is tenant-wide (which unit a line's discount value
  // means), matching the web app — /api/v1/config already sends all of this,
  // POS.tsx previously only read 2 of the 6 fields and hardcoded a
  // percentage-only, unrestricted, no-preset, no-approval-threshold input
  // regardless of what the tenant actually configured server-side.
  const invoicesSettings = appConfig?.module_settings?.invoices || appConfig?.invoices || {};
  const canApplyDeepDiscount = mayDeepDiscount(heldPermissions);
  const canApplyDiscount = mayDiscount(heldPermissions);
  const discountUiEnabled = (invoicesSettings.discount_enabled ?? false) && canApplyDiscount;
  const discountType: 'percentage' | 'fixed' = invoicesSettings.discount_type === 'fixed' ? 'fixed' : 'percentage';
  const discountApprovalThreshold: number | null = invoicesSettings.discount_approval_threshold ?? null;
  const predefinedDiscountRates: number[] = Array.isArray(invoicesSettings.predefined_discount_rates)
    ? invoicesSettings.predefined_discount_rates
    : [5, 10, 15, 20, 25];
  const allowedDiscountRates = (!discountApprovalThreshold || canApplyDeepDiscount)
    ? predefinedDiscountRates
    : predefinedDiscountRates.filter(rate => rate <= discountApprovalThreshold);

  /**
   * The manual discount type a line carries, for the preview and for the row
   * that is saved and pushed alike.
   *
   * Both have to read the discount setting, not just the typed value: a line
   * holding a `discountValue` from before the setting was turned off was
   * previewed with no manual discount and saved claiming one, so the figure the
   * cashier was shown and the figure the push stored came apart.
   */
  const manualDiscountTypeFor = (discountValue: number | null | undefined): 'percentage' | 'fixed' | 'none' =>
    discountUiEnabled && (discountValue ?? 0) > 0 ? discountType : 'none';

  // Which of the three price-list layers the tenant has turned on. A server old
  // enough not to send these keeps both, since that was the behaviour before
  // the flags existed. The client layer is not switchable — it follows whatever
  // the client record is linked to.
  const pricingSettings = appConfig?.pricing || {};
  const invoicePriceListLayerEnabled = pricingSettings.invoice_layer_enabled !== false;
  const linePriceListLayerEnabled = pricingSettings.line_item_layer_enabled !== false;

  const activePriceLists = useMemo(() => priceLists.filter(isActivePriceList), [priceLists]);

  // The tenant's own calendar. The business day a sale is filed on is the
  // shop's, not the terminal's: the push stores `issue_date` as sent, so a
  // machine in another zone — or one whose clock is set back — files sales into
  // a period the shop has closed.
  const tenantCalendar = useMemo(() => readTenantCalendar(appConfig), [appConfig]);
  const clockIsBehind = clockIsBehindBusinessDay(tenantCalendar);
  const paymentConfig = useMemo(() => readPaymentConfiguration(appConfig?.payments), [appConfig]);
  const boundPaymentAccounts = validPaymentBindings(paymentConfig, paymentAccounts);
  const registerMode = cashManagementEnabled(appConfig);
  const registerCashAccountId = registerCashAccount(paymentConfig, cashRegister);
  const cashAccountId = registerMode ? registerCashAccountId : (boundPaymentAccounts[paymentConfig.cash_method || ''] ?? null);
  /**
   * What this terminal cannot do, re-read from the configuration every sync wrote.
   *
   * `appConfig` is a live query over `syncState['config']`, which `GET /api/v1/config` rewrites
   * on every pull along with `user.permissions`, the credit terms and the sellable document
   * types. So a right revoked at noon narrows this till at noon rather than at tomorrow's
   * login, with no re-render of its own needed.
   *
   * It reports and never refuses. The charge button's own blockers are elsewhere and stay
   * there; a verdict that also disabled it would be a second opinion on the same question,
   * free to disagree with the submit.
   */
  const readiness = useMemo(() => terminalReadiness({
    binding: {
      config: appConfig,
      storeId: activeStore?.id ?? null,
      userId: currentUser?.id ?? null,
      held: heldRegister,
      waiver: registerWaiver,
      paymentConfig,
      hasCashBinding: hasCashBinding(paymentConfig, paymentAccounts),
    },
    permissions: heldPermissions,
    scope: permissionScope,
    calendar: tenantCalendar,
  }), [appConfig, activeStore?.id, currentUser?.id, heldRegister, registerWaiver, paymentConfig, paymentAccounts, heldPermissions, permissionScope, tenantCalendar]);

  // No tender is offered to a user who may not take payment: the push refuses
  // the whole sale over an embedded payment they are not entitled to, so the
  // sale goes unpaid for a cashier to collect instead (decision 7, `D §7.1`).
  const availablePaymentMethods = useMemo(
    () => canCollect
      ? getAvailablePaymentMethods(paymentConfig).filter(method => method.value !== paymentConfig.cash_method || cashAccountId !== null)
      : [],
    [canCollect, paymentConfig, cashAccountId],
  );
  // The terms the company offers, and whether this seller may sell on them.
  // Both come from the server: a term the tenant does not offer is refused
  // `credit_days_invalid` at the push, so an unread config offers cash only.
  const creditTerms = useMemo(() => readCreditTerms(appConfig), [appConfig]);
  const creditOffered = mayOfferCredit(creditTerms, heldPermissions);
  const offeredTerms = offeredCreditDays(creditTerms, heldPermissions);
  const creditDaysAreOpen = mayTypeAnyCreditDay(creditTerms, heldPermissions);
  const isCreditSale = paymentType === CREDIT && creditOffered;
  // Whether this sale is one the till collects on. Decided by the right alone,
  // never by whether a usable account happens to be configured: an empty method
  // list is a misconfiguration the checkout must refuse, not a reason to record
  // the sale unpaid and leave the cash outside any register session. Unread
  // permissions read as collecting, so the refusal stands until they arrive.
  // A credit sale takes no money now whatever the seller may collect: the
  // balance is owed on the document until its due date.
  const takingPayment = !isCreditSale && (!permissionsKnown || canCollect);
  const selectedPaymentMethod = availablePaymentMethods.find(method => method.value === paymentMethod);
  const selectedAccountId = paymentMethod === paymentConfig.cash_method ? cashAccountId : checkoutAccountId;
  // A credit sale takes no money now, so no tender is being counted: without
  // `takingPayment` here the cash method stays selected behind the hidden
  // selector, the tendered field goes on asking for money the sale does not
  // collect, and a tender typed before the terms were agreed refuses the sale.
  const isCashSale = takingPayment && Boolean(paymentConfig.cash_method) && paymentMethod === paymentConfig.cash_method;

  const sellerSettings = useMemo(() => readSellerSettings(appConfig), [appConfig]);
  const clientSellerId = clientsById.get(selectedClientId)?.salesman_id ?? null;
  const clientSellerType = clientsById.get(selectedClientId)?.salesman_type ?? null;
  useEffect(() => {
    setSellerId(defaultSeller(sellerSettings, { salesman_id: clientSellerId, salesman_type: clientSellerType })?.id ?? '');
  }, [sellerSettings, selectedClientId, clientSellerId, clientSellerType]);
  const selectedSeller = sellerSettings.sellers.find(option => option.id === sellerId)
    ?? (sellerSettings.defaultForCurrentUser?.id === sellerId ? sellerSettings.defaultForCurrentUser : null);

  // The register can be closed or handed over from the web; a terminal that kept selling
  // into it would only find out when its sales synced as late cash.
  useEffect(() => {
    if (!registerMode || !isOnline || !activeStore?.id || !heldRegister?.id) return;

    const check = async () => {
      try {
        const status = await fetchRegisterStatus(activeStore.id);
        if (status.enabled && status.own_session?.id !== heldRegister.id) {
          await db.syncState.delete('cashSession');
          setToast({ message: t('registerClosedElsewhere'), type: 'error' });
        }
      } catch {
        return;
      }
    };

    check();
    const interval = setInterval(check, 3 * 60 * 1000);
    window.addEventListener('focus', check);
    const unregister = registerTrigger('registerStatus', check);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', check);
      unregister();
    };
  }, [registerMode, isOnline, activeStore?.id, heldRegister?.id]);

  const heldRegisterId = heldRegister?.id ?? null;
  const waiverUserId = registerWaiver?.user_id ?? null;
  // The shared register is somebody else's shift; it closes without this terminal hearing of it.
  useEffect(() => {
    if (!registerMode || !isOnline || !activeStore?.id || heldRegisterId || !waiverUserId) return;

    const check = async () => {
      try {
        const status = await fetchRegisterStatus(activeStore.id);
        const waiver = (await db.syncState.get('registerWaiver'))?.value as RegisterWaiver | undefined;
        if (!status.enabled || !waiver) return;
        const current = waiver.session ?? null;
        const next = sharedRegisterAfter(status, current);
        if (next?.id === current?.id && next?.status === current?.status) return;

        await db.syncState.put({ key: 'registerWaiver', value: { ...waiver, session: next } });
        if (!current) return;
        const name = (session: RegisterSession) => session.drawer?.name || session.session_number || '—';
        setToast(next
          ? { message: t('registerSharedMoved', { register: name(current), next: name(next) }), type: 'success' }
          : { message: t('registerSharedClosed', { register: name(current) }), type: 'error' });
      } catch {
        return;
      }
    };

    check();
    const interval = setInterval(check, 3 * 60 * 1000);
    window.addEventListener('focus', check);
    const unregister = registerTrigger('sharedRegister', check);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', check);
      unregister();
    };
  }, [registerMode, isOnline, activeStore?.id, heldRegisterId, waiverUserId]);

  const validCheckoutAccount = selectedPaymentMethod && accountsForMethod(paymentConfig, selectedPaymentMethod).some(account => account.id === selectedAccountId);

  useEffect(() => {
    if (!availablePaymentMethods.some(method => method.value === paymentMethod)) {
      setPaymentMethod(availablePaymentMethods[0]?.value || '');
    }
  }, [availablePaymentMethods, paymentMethod]);

  // The document tags any rule on this terminal keys on. None, and the till
  // shows no tag field at all: a tag that no rule answers to prices nothing.
  const offeredTags = useMemo(() => offeredDocumentTags(mappedRules), [mappedRules]);

  /**
   * Choose the kind of document this sale is, and take the type's defaults with it.
   *
   * `/sync/invoices` applies none of them — `TypeDefaults::fill` runs on the
   * web's own routes only — so the price list, the payment type and the term
   * are applied here or nowhere. The default price list is treated as a pick
   * the cashier made: it outranks the client's list, exactly as a list chosen
   * by hand does, or switching client would silently reprice the sale off the
   * type's own list.
   */
  const chooseInvoiceType = (id: string) => {
    setInvoiceTypeId(id || null);

    const defaults = invoiceTypeById(invoiceTypes, id)?.defaults;
    if (!defaults) return;

    if (defaults.price_list_id) {
      priceListTouchedRef.current = true;
      setSelectedPriceListId(defaults.price_list_id);
    }

    if (defaults.payment_type === CREDIT && mayOfferCredit(creditTerms, heldPermissions)) {
      setPaymentType(CREDIT);
      setCreditDays(creditTermFor(creditTerms, heldPermissions, defaults.due_in_days));
    } else if (defaults.payment_type === CASH) {
      setPaymentType(CASH);
    }
  };

  const toggleSaleTag = (tag: string) =>
    setSaleTags(prev => (prev.includes(tag) ? prev.filter(entry => entry !== tag) : [...prev, tag]));

  const showLinePriceList = linePriceListLayerEnabled && activePriceLists.length > 0;

  const calculateTotals = () => {
    if (cart.length === 0) {
      return {
        grossSubtotal: 0,
        subtotal: 0,
        discountAmount: 0,
        taxAmount: 0,
        total: 0,
        items: [],
        failed: false,
      };
    }

    const calc = getPricingCalculatorForProducts(cart.map(item => item.product));

    const payload = {
      client_id: selectedClientId || null,
      price_list_id: selectedPriceListId || null,
      tags: saleTags,
      items: cart.map((item, idx) => ({
        index: idx,
        product_id: item.product.id,
        sku: item.product.sku,
        quantity: item.quantity,
        manual_discount_type: manualDiscountTypeFor(item.discountValue),
        manual_discount_value: item.discountValue ?? 0,
        price_list_id: item.priceListId ?? null,
        price_overridden: item.typedPrice !== undefined,
        unit_price_with_tax: item.typedPrice ?? null
      }))
    };

    try {
      const result = calc.preview(payload);

      return {
        grossSubtotal: result.totals.gross_subtotal,
        subtotal: result.totals.subtotal,
        discountAmount: result.totals.discount,
        taxAmount: result.totals.tax_amount,
        total: result.totals.total,
        items: result.items,
        failed: false,
      };
    } catch (error) {
      console.error('[Pricing] preview failed', error);
      return { grossSubtotal: 0, subtotal: 0, discountAmount: 0, taxAmount: 0, total: 0, items: [], failed: true };
    }
  };

  const totals = calculateTotals();

  // Lines whose whole discount is over the tenant's approval threshold. A
  // pricing rule can put a line here on its own, which no cap on the cashier's
  // input can prevent, so the cart has to refuse rather than the sync.
  const overDiscountedLines = linesOverDiscountThreshold(
    totals.items ?? [],
    discountApprovalThreshold,
    canApplyDeepDiscount,
  );

  // Lines the cashier priced under what the goods cost, without the right that waives the floor.
  // `invoices:sell_below_cost` is its own right on the server and the push checks no floor at
  // all, so a typed price under cost is refused here or nowhere.
  const underCostLines = linesUnderCostFloor(totals.items ?? [], canSellBelowCost);
  // Lines already carrying a hand-typed price, on a terminal where nobody may type one. The
  // right keeps the field off the screen; it cannot unpin a line a restore brought back, and
  // the push keeps whatever `unit_price` it is sent, so the sale is refused here or nowhere.
  const pinnedLines = linesPinnedWithoutRight(totals.items ?? [], mayTypeSalePrice);
  // The same lines judged by the quote right, because `/sync/quotes` stores the price it is
  // sent and asks for neither — so a typed line on a quote is refused here or nowhere.
  const quotePinnedLines = linesPinnedWithoutRight(totals.items ?? [], mayTypeQuotedPrice);

  // A cash sale the tenant will not have without an open register
  // (`invoices.require_open_register`). The push runs as "replaying", where the
  // server's own two rules stand down, so this is the only place it can hold.
  const registerRequiredForSale = saleNeedsAnOpenRegister({ config: appConfig, paymentType: isCreditSale ? CREDIT : CASH, openRegister: cashRegister });

  const billingClientAwaitsApproval = awaitsApproval(clients.find(client => client.id === selectedClientId));

  // The client being billed and the one whose credit it spends. A contact buys
  // on its parent's credit (`Client::getBillingClient`), and the parent is read
  // from Dexie rather than from the search results, which need not contain it.
  const creditClient = useLiveQuery(
    async () => selectedClientId ? (await db.clients.get(selectedClientId)) ?? null : null,
    [selectedClientId],
    null,
  );
  const creditParent = useLiveQuery(
    async () => creditClient?.parent_id ? (await db.clients.get(creditClient.parent_id)) ?? null : null,
    [creditClient?.parent_id],
    null,
  );
  const creditBillingClient = billingClientFor(creditClient, creditParent);
  // The credit sales this terminal has rung and not yet pushed, by the client
  // whose credit each spends. The synced `balance` is as old as the last client
  // pull, so without these a second sale is measured as though the first had
  // never happened — and the server, which settles each push against the
  // balance as it stands then, answers the difference as `rejected`.
  const queuedCreditSales = useLiveQuery(async (): Promise<QueuedCreditSale[]> => {
    const queued = (await db.pendingInvoices.where('is_synced').equals(0).toArray())
      .filter(invoice => invoice.payment_type === CREDIT);
    if (queued.length === 0) return [];

    const owners = await db.clients.bulkGet([...new Set(queued.map(invoice => invoice.client_id))]);
    const ownerById = new Map(owners.filter(Boolean).map(owner => [owner!.id, owner!]));
    const parentIds = [...new Set([...ownerById.values()].map(owner => owner.parent_id).filter(Boolean))] as string[];
    const parents = await db.clients.bulkGet(parentIds);
    const parentById = new Map(parents.filter(Boolean).map(parent => [parent!.id, parent!]));

    return queued.map(invoice => {
      const owner = ownerById.get(invoice.client_id) ?? null;
      const billing = billingClientFor(owner, owner?.parent_id ? parentById.get(owner.parent_id) ?? null : null);

      return {
        id: invoice.id,
        billing_client_id: billing?.id ?? invoice.client_id,
        payment_type: invoice.payment_type ?? null,
        total: invoice.total,
      };
    });
  }, [], [] as QueuedCreditSale[]);
  const creditReserved = reservedCredit(creditBillingClient?.id, queuedCreditSales ?? [], editingInvoiceId);
  const creditAvailable = spendableCredit(creditBillingClient, creditReserved);
  // The date the push will derive the due date from is the date the sale was
  // rung, which an edit keeps — not today, or an edit made the next morning
  // quotes the customer a date the server will not store.
  const creditDueDate = dueDateFor(
    businessDate(editingInvoiceId && editedDocument ? editedDocument.created_at : nowIso(), tenantCalendar),
    paymentType,
    creditDays,
  );
  // A sale rung on terms, opened by someone this terminal may not sell credit
  // for. Saving it records a cash sale, which is the only thing the push would
  // take from them; the cashier is told rather than left to notice.
  const creditTermsDropped = permissionsKnown
    && editingInvoiceId !== null
    && editedDocument?.payment_type === CREDIT
    && !creditOffered;
  // The refusal a sync would answer with, in the server's own order. Read off
  // the chosen term rather than off `isCreditSale`, so a right withdrawn
  // mid-shift shows the reason the push would give instead of quietly
  // re-terming the sale.
  const creditRefusal = paymentType === CREDIT
    ? creditSaleRefusal({
        terms: creditTerms,
        held: heldPermissions,
        client: creditClient,
        billingClient: creditBillingClient,
        clientName: typedClient.client_name ?? null,
        days: creditDays,
        total: totals.total,
        reserved: creditReserved,
        postsNow: postsToAccountNow(appConfig, saleType?.id ?? null),
      })
    : null;

  // The term follows what the company offers and what this seller may choose:
  // credit withdrawn puts the sale back on cash, and a term that is no longer
  // on offer falls back to the default the server would hold them to.
  //
  // The chosen type is watched as well as the rights, because a sale may be put
  // back on credit after this has run — opening a queued credit sale does
  // exactly that. Left on credit it was stored as cash anyway, while the
  // refusal that reads off the chosen type kept the charge button dead: the
  // alert said the sale would be saved as cash and nothing could save it.
  useEffect(() => {
    if (!permissionsKnown) return;

    if (!mayOfferCredit(creditTerms, heldPermissions)) {
      setPaymentType(CASH);
      setCreditDays(null);
      return;
    }

    const offered = offeredCreditDays(creditTerms, heldPermissions);
    const anyDay = mayTypeAnyCreditDay(creditTerms, heldPermissions);

    setCreditDays(current => current !== null && (anyDay || offered.includes(current))
      ? current
      : creditTerms.defaultTerm);
  }, [creditTerms, heldPermissions, permissionsKnown, paymentType]);

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    return registerTill({
      setCart, setSelectedClientId, setSelectedPriceListId, setPaymentMethod,
      setCheckoutAccountId, setCashTendered, setSellerId, setEditingInvoiceId,
      setPaymentType, setCreditDays,
      submit: handleCheckoutSubmit,
      discountType,
      state: () => ({ cart, selectedClientId, selectedPriceListId, paymentMethod,
        checkoutAccountId, cashTendered, editingInvoiceId, isOnline, totals,
        paymentType, creditDays, creditDueDate, creditOffered, offeredTerms, creditAvailable,
        creditReserved, creditTermsDropped, isCashSale, takingPayment, creditRefusal }),
    });
  });

  // Cart operations
  /**
   * Put a product in the cart, asking first if the terminal thinks it has none.
   *
   * Selling past zero is rejected by the server on push, which is the worst
   * moment to find out: the receipt has printed and the money is in the
   * drawer. The stock figure here is only as fresh as the last sync, so this
   * asks rather than refuses — a service has no stock at all, and a shop that
   * knows better should not be blocked by a stale number.
   *
   * What counts as none is what the store can part with: its quantity less the
   * units another document is holding, which is what the web sells.
   */
  const addToCart = (product: LocalProduct) => {
    const alreadyInCart = cart.some(item => item.product.id === product.id);
    const tracksStock = !product.is_service;
    const sellable = lineStock({ onHand: Number(product.quantity ?? 0), reserved: productReserved(product), committed: 0 }).sellable;
    if (tracksStock && !alreadyInCart && sellable <= 0) {
      if (!window.confirm(t('outOfStockConfirm', { name: product.name }))) return;
    }

    setCart(prev => {
      const existing = prev.find(item => item.product.id === product.id);
      if (existing) {
        return prev.map(item => 
          item.product.id === product.id 
            ? { ...item, quantity: item.quantity + 1 } 
            : item
        );
      }
      return [...prev, { product, quantity: 1 }];
    });
  };

  const updateQuantity = (productId: string, delta: number) => {
    clearQuantityDraft(productId);
    setCart(prev =>
      prev.map(item => {
        if (item.product.id === productId) {
          const newQty = item.quantity + delta;
          return newQty > 0 ? { ...item, quantity: newQty } : null;
        }
        return item;
      }).filter(Boolean) as any
    );
  };

  const clearQuantityDraft = (productId: string) => {
    setQuantityDrafts(prev => {
      if (!(productId in prev)) return prev;
      const next = { ...prev };
      delete next[productId];
      return next;
    });
  };

  /**
   * Type a line quantity instead of clicking the stepper once per unit.
   *
   * The draft holds what is in the field so it can be emptied mid-edit; the
   * cart only moves on a whole number above zero, and the draft is dropped on
   * blur so the field falls back to the quantity that was actually accepted.
   */
  const setLineQuantity = (productId: string, raw: string) => {
    setQuantityDrafts(prev => ({ ...prev, [productId]: raw }));
    if (!/^\d+$/.test(raw)) return;
    const parsed = Number.parseInt(raw, 10);
    if (parsed < 1) return;
    setCart(prev => prev.map(item => item.product.id === productId ? { ...item, quantity: parsed } : item));
  };

  const removeFromCart = (productId: string) => {
    setCart(prev => {
      const removed = prev.find(item => item.product.id === productId);
      if (removed) setLastRemovedLine(removed);
      return prev.filter(item => item.product.id !== productId);
    });
  };

  const undoRemoveLine = () => {
    if (!lastRemovedLine) return;
    setCart(prev => prev.some(item => item.product.id === lastRemovedLine.product.id)
      ? prev
      : [...prev, lastRemovedLine]);
    setLastRemovedLine(null);
  };

  /**
   * The largest discount this user may put on a line, in whichever unit the
   * tenant bills discounts.
   *
   * Measured on what the whole line will be discounted by, pricing rules
   * included, because that is the figure both servers test: a line a rule had
   * already taken 15% off plus a typed 20% was allowed here and refused at sync
   * `invalid`, which is not retryable.
   */
  const lineDiscountCeiling = (productId: string): number | null => typedDiscountCeiling(
    totals.items?.find((line: any) => line.product_id === productId),
    discountApprovalThreshold,
    discountType,
    canApplyDeepDiscount,
  );

  const setLineDiscount = (productId: string, value: number) => {
    const ceiling = lineDiscountCeiling(productId);
    const allowed = ceiling === null ? value : Math.min(value, ceiling);
    setCart(prev => prev.map(item =>
      item.product.id === productId ? { ...item, discountValue: allowed > 0 ? allowed : undefined } : item
    ));
  };

  const setLinePriceList = (productId: string, value: string) => {
    setCart(prev => prev.map(item =>
      item.product.id === productId ? { ...item, priceListId: value || null } : item
    ));
  };

  /**
   * Put the cashier's own price on a line, or give the line back to the engine.
   *
   * The figure is kept as typed — the convention the screen reads in — and converted to the
   * stored net by the calculator, which is also where the line stops being re-priced. Keeping
   * the net here as well would mean two figures for one price, and the one the push stores is
   * the one nobody checked. Which figures count as typed at all is `committedTypedPrice`.
   */
  const setLineTypedPrice = (productId: string, typed: number | null) => {
    if (!priceEditingOffered) return;
    setCart(prev => prev.map(item => {
      if (item.product.id !== productId) return item;
      if (typed === null) {
        const { typedPrice: _dropped, ...released } = item;
        return released;
      }
      return { ...item, typedPrice: Math.max(typed, 0) };
    }));
  };

  const setPriceDraft = (productId: string, raw: string) =>
    setPriceDrafts(prev => ({ ...prev, [productId]: raw }));

  const clearPriceDraft = (productId: string) => {
    setPriceDrafts(prev => {
      if (!(productId in prev)) return prev;
      const next = { ...prev };
      delete next[productId];
      return next;
    });
  };

  const commitPriceDraft = (productId: string) => {
    const draft = priceDrafts[productId];
    clearPriceDraft(productId);
    const item = cart.find(line => line.product.id === productId);
    if (draft === undefined || !item) return;

    const committed = committedTypedPrice(draft, linePriceField(item));
    if (committed !== null) setLineTypedPrice(productId, committed);
  };

  // Cart-only reset, used after a sale/quote completes — does NOT touch the
  // selected client. The previous version always reset selectedClientId back
  // to the walk-in customer here, so every consecutive sale to the same
  // repeat customer silently re-priced (and re-recorded) against "Walk-in
  // Customer" unless the cashier remembered to re-pick them every time.
  //
  // A typed name is the other way round: the counter account stays chosen,
  // because the next customer at the counter is one too, but the name belongs
  // to the document that just printed. Left standing it bills the next walk-in
  // under the last one's name.
  const resetCart = () => {
    setCart([]);
    setCashTendered('');
    setPaymentType(CASH);
    setTypedClientName('');
    setTypedClientTaxId('');
    setSaleTags([]);
    setInvoiceTypeId(null);
    setEditedDocument(null);
    priceListTouchedRef.current = false;
    saleKeyRef.current = null;
  };

  // Full reset — cart, discounts, AND client — reserved for the explicit
  // "Clear Cart" button, where resetting the client is actually intended.
  const clearCart = () => {
    setCheckoutAccountId('');
    resetCart();
    setSelectedClientId('');
    setTypedClientName('');
    setTypedClientTaxId('');
    preselectAppliedRef.current = false;
    setEditingInvoiceId(null);
  };

  const canModifyInvoice = (invoice: PendingInvoice) =>
    canModifyLocally({ ...invoice, sync_status: documentStatus(invoice) });

  const handleEditInvoice = async (invoice: PendingInvoice) => {
    if (!canModifyInvoice(invoice)) return;

    const products = await db.products.bulkGet(invoice.items.map(item => item.product_id));
    const missingCount = products.filter(product => !product).length;
    if (missingCount > 0) {
      setToast({ message: t('invoiceEditMissingProducts', { count: missingCount }), type: 'error' });
      return;
    }

    setCart(invoice.items.map((item, index) => ({
      product: products[index]!,
      quantity: item.quantity,
      priceListId: item.price_list_id ?? undefined,
      discountValue: item.manual_discount_value ?? undefined,
      typedPrice: item.typed_price ?? undefined,
    })));
    setSelectedClientId(invoice.client_id);
    setTypedClientName(invoice.client_name ?? '');
    setTypedClientTaxId(invoice.client_tax_id ?? '');
    setSaleTags(documentTags(invoice.tags));
    setInvoiceTypeId(invoice.invoice_type_id ?? null);
    setPaymentMethod(canonicalPaymentMethod(invoice.payment_method));
    setPaymentType(invoice.payment_type === CREDIT ? CREDIT : CASH);
    setCreditDays(invoice.credit_days ?? null);
    setEditedDocument({
      created_at: invoice.created_at,
      payment_type: invoice.payment_type === CREDIT ? CREDIT : CASH,
    });
    setCheckoutAccountId(invoice.payment_account_id || '');
    setEditingInvoiceId(invoice.id);
    setSelectedInvoiceDetails(null);
    setActiveTab('checkout');
    setToast({ message: t('invoiceLoadedForEditing'), type: 'success' });
  };

  /**
   * Push one rejected sale again, now, at the cashier's request.
   *
   * Naming the invoice bypasses the backoff and the 'blocked' gate — the point
   * of the button is that a person has reason to believe the cause is fixed,
   * such as the product being restored on the server.
   */
  const handleRetryInvoice = async (invoice: PendingInvoice) => {
    setRetryingInvoiceId(invoice.id);
    try {
      const result = await pushLocalInvoices(invoice.id);
      const refreshed = await db.pendingInvoices.get(invoice.id);
      if (!refreshed || refreshed.is_synced === 1) {
        setSelectedInvoiceDetails(null);
        setToast({ message: t('syncSuccess'), type: 'success' });
      } else {
        setSelectedInvoiceDetails(refreshed);
        setToast({ message: result.error || refreshed.sync_error || t('statusFailed'), type: 'error' });
      }
    } finally {
      setRetryingInvoiceId(null);
    }
  };

  /**
   * Give a rejected sale a way out.
   *
   * The money is already in the drawer and the receipt already printed, so the
   * sale cannot simply be discarded — its items go back into the cart to be
   * rung again against whatever the server will now accept, and the original
   * is removed so the same sale cannot reach the server twice.
   */
  const handleVoidAndRering = async (invoice: PendingInvoice) => {
    if (!window.confirm(t('syncVoidConfirm'))) return;
    await handleEditInvoice(invoice);
    await db.pendingInvoices.delete(invoice.id);
    setEditingInvoiceId(null);
  };

  /**
   * Print a stored sale again, through the same builder the till used.
   *
   * A reprint has to be the document the customer was handed, not a
   * differently-shaped summary printing product ids and its own arithmetic,
   * so it reads the line snapshots rather than the catalogue.
   */
  const reprintInvoice = (invoice: PendingInvoice) => {
    const client = clientsById.get(invoice.client_id);
    const grossSubtotal = cents(invoice.items.reduce((sum, it) => sum + cents(it.quantity * it.price), 0));
    const receipt = buildReceiptText({
      store: activeStore,
      reference: invoice.invoice_number || invoice.id,
      issuedAt: new Date(invoice.created_at),
      locale: getLanguage() === 'es' ? 'es-HN' : 'en-US',
      clientName: documentClientName(invoice, client?.name) ?? undefined,
      clientTaxId: documentClientTaxId(invoice, client?.identification_number) ?? undefined,
      lines: invoice.items.map(it => ({
        name: it.name || it.sku || it.product_id,
        sku: it.sku || null,
        quantity: it.quantity,
        unit_price: it.price,
        discount_amount: it.discount_amount ?? 0,
        tax_amount: it.tax_amount,
        tax_rate_value: it.tax_rate ?? null,
      })),
      grossSubtotal,
      discountAmount: invoice.discount_amount,
      taxAmount: invoice.tax_amount,
      total: invoice.total,
      sequence: invoice.sequence ?? null,
      isProvisional: invoice.is_synced === 0,
    }, receiptLabels());

    if (isTauri() && invoke) {
      const payload = Array.from(new TextEncoder().encode(receipt));
      invoke('print_raw_escpos', { portPath: printerPort, payload })
        .then(() => setToast({ message: t('toastPrintSuccess'), type: 'success' }))
        .catch((e: any) => setToast({ message: t('toastPrintFail', { error: e.message || e }), type: 'error' }));
    } else {
      setToast({ message: t('toastRePrintTrigger'), type: 'success' });
    }
  };

  /**
   * Load an accepted quote into the cart at the prices it quoted.
   *
   * Converting used to mean reading the quote and re-ringing every line by
   * hand, which re-prices against today's rules and can produce a total the
   * customer was never quoted. The stored quote carries its price list and,
   * per line, the list price and the discount that were applied, so the cart
   * can be rebuilt from it exactly.
   *
   * Lines whose product has since left the catalogue are dropped rather than
   * silently priced from nothing, and the cashier is told how many.
   */
  const handleConvertQuoteToInvoice = async (quote: LocalQuote) => {
    if (!window.confirm(t('convertQuoteConfirm'))) return;

    const products = await db.products.bulkGet(quote.items.map(item => item.product_id));
    const lines = quote.items
      .map((item, index) => ({ item, product: products[index] }))
      .filter((line): line is { item: typeof quote.items[number]; product: LocalProduct } => Boolean(line.product));

    if (lines.length === 0) {
      setToast({ message: t('invoiceEditMissingProducts', { count: quote.items.length }), type: 'error' });
      return;
    }

    setCart(lines.map(({ item, product }) => ({
      product,
      quantity: item.quantity,
      priceListId: item.price_list_id ?? undefined,
      discountValue: item.manual_discount_value ?? undefined,
      typedPrice: item.typed_price ?? undefined,
    })));
    setSelectedClientId(quote.client_id);
    setSelectedPriceListId(quote.price_list_id ?? '');
    setSaleTags(documentTags(quote.tags));
    setSelectedQuoteDetails(null);
    setActiveTab('checkout');

    const dropped = quote.items.length - lines.length;
    setToast({
      message: dropped > 0
        ? t('invoiceEditMissingProducts', { count: dropped })
        : t('quoteConverted'),
      type: dropped > 0 ? 'error' : 'success',
    });
  };

  /**
   * Take what was typed or scanned into the search box and act on it.
   *
   * A barcode scanner types the code and presses Enter, and nothing was
   * listening — so scanning fell back to reading the grid and clicking the
   * right card, which is slower than the keyboard it was meant to replace.
   *
   * An exact code goes straight into the cart and clears the box, ready for
   * the next scan. Anything else is left as a search, because guessing at a
   * partial match would put the wrong product in the cart.
   */
  const handleCheckoutSearchEnter = async () => {
    const term = checkoutSearchInput.trim();
    if (!term) return;

    const exact = await db.products.where('barcode').equals(term).first()
      ?? await db.products.where('sku').equalsIgnoreCase(term).first();

    if (!exact) {
      setCheckoutSearch(term);
      return;
    }

    addToCart(exact);
    setCheckoutSearchInput('');
    setCheckoutSearch('');
  };

  /**
   * Function-key accelerators for the till.
   *
   * Everything on the checkout screen was a mouse or touch target, so a busy
   * counter had no way to work without leaving the keyboard the scanner is
   * already driving. F2 focuses the search, F4 the client, F12 charges.
   *
   * They are deliberately function keys: a cashier scanning barcodes is
   * typing into a field most of the time, so a letter accelerator would
   * either need a modifier or would fight the scanner.
   */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (activeTab !== 'checkout') return;

      if (event.key === 'F2') {
        event.preventDefault();
        checkoutSearchRef.current?.focus();
        checkoutSearchRef.current?.select();
      } else if (event.key === 'F4') {
        event.preventDefault();
        setIsBillingDropdownOpen(true);
      } else if (event.key === 'F12') {
        event.preventDefault();
        if (cart.length > 0 && !totals.failed) handleCheckoutSubmit();
      }
    };

    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeTab, cart.length, totals.failed]);

  /**
   * Park the current sale so the till is free for the next customer.
   *
   * The customer who has gone back for something else is a routine event at a
   * counter with a queue, and the only way to serve anyone behind them was to
   * lose the cart. Held sales live in Dexie rather than in React state, so a
   * reload, a crash or a shift change does not take them with it.
   */
  const holdCurrentCart = async () => {
    if (cart.length === 0) return;
    const held = {
      id: 'held-' + Math.random().toString(36).slice(2, 9),
      heldAt: new Date().toISOString(),
      clientId: selectedClientId,
      clientName: clientsById.get(selectedClientId)?.name ?? null,
      typedClientName: typedClientName,
      typedClientTaxId: typedClientTaxId,
      invoiceTypeId,
      tags: saleTags,
      priceListId: selectedPriceListId,
      total: totals.total,
      items: cart.map(item => ({
        product_id: item.product.id,
        quantity: item.quantity,
        priceListId: item.priceListId ?? null,
        discountValue: item.discountValue ?? null,
        typedPrice: item.typedPrice ?? null,
      })),
    };
    await db.syncState.put({ key: 'heldCarts', value: [...heldCarts, held] });
    resetCart();
    setToast({ message: t('holdCart'), type: 'success' });
  };

  const resumeHeldCart = async (heldId: string) => {
    const held = heldCarts.find((h: any) => h.id === heldId);
    if (!held) return;

    const products = await db.products.bulkGet(held.items.map((i: any) => i.product_id));
    const lines = held.items
      .map((item: any, index: number) => ({ item, product: products[index] }))
      .filter((line: any) => Boolean(line.product));

    setCart(lines.map(({ item, product }: any) => ({
      product,
      quantity: item.quantity,
      priceListId: item.priceListId ?? undefined,
      discountValue: item.discountValue ?? undefined,
      typedPrice: typeof item.typedPrice === 'number' ? item.typedPrice : undefined,
    })));
    setSelectedClientId(held.clientId);
    setTypedClientName(typeof held.typedClientName === 'string' ? held.typedClientName : '');
    setTypedClientTaxId(typeof held.typedClientTaxId === 'string' ? held.typedClientTaxId : '');
    setSaleTags(documentTags(held.tags));
    setInvoiceTypeId(typeof held.invoiceTypeId === 'string' ? held.invoiceTypeId : null);
    setSelectedPriceListId(held.priceListId || '');
    await db.syncState.put({ key: 'heldCarts', value: heldCarts.filter((h: any) => h.id !== heldId) });

    const dropped = held.items.length - lines.length;
    if (dropped > 0) setToast({ message: t('invoiceEditMissingProducts', { count: dropped }), type: 'error' });
  };

  const discardHeldCart = async (heldId: string) => {
    await db.syncState.put({ key: 'heldCarts', value: heldCarts.filter((h: any) => h.id !== heldId) });
  };

  /**
   * Rebind the deposit accounts this terminal posts to. The store is not
   * rebindable and is never written here.
   *
   * A signed-in terminal is bound to one store for the whole session: stock,
   * store prices and price-list overrides are all pulled for it, and documents
   * already rung carry it. Switching underneath a live session meant the
   * catalogue, the open register and the sales just taken could each belong to a
   * different store for a moment, so the store is chosen once at terminal setup
   * and changing it means signing out.
   */
  const handleRebindAccounts = async (accounts: PaymentBindings) => {
    if (!hasCashBinding(paymentConfig, accounts)) return;
    if (cart.length > 0) {
      setToast({ message: t('rebindBlockedByCart'), type: 'error' });
      return;
    }
    if (await db.pendingInvoices.where('is_synced').equals(0).count()) {
      setToast({ message: t('rebindPendingSales'), type: 'error' });
      return;
    }
    if (!window.confirm(t('rebindConfirm'))) return;

    await db.syncState.put({ key: 'paymentAccounts', value: validPaymentBindings(paymentConfig, accounts) });
    setPaymentAccounts(validPaymentBindings(paymentConfig, accounts));
    setToast({ message: t('rebindDone'), type: 'success' });
  };

  const handleDeleteInvoice = async () => {
    if (!invoicePendingDelete || !canModifyInvoice(invoicePendingDelete)) return;
    await db.pendingInvoices.delete(invoicePendingDelete.id);
    if (selectedInvoiceDetails?.id === invoicePendingDelete.id) setSelectedInvoiceDetails(null);
    if (editingInvoiceId === invoicePendingDelete.id) clearCart();
    setInvoicePendingDelete(null);
    setToast({ message: t('invoiceDeletedSuccess'), type: 'success' });
  };

  // Client registration submit
  const handleCreateClientSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!clientName.trim()) return;

    try {
      const newId = 'c-local-' + crypto.randomUUID();
      const newClient: LocalClient = {
        id: newId,
        name: clientName,
        phone: clientPhone || null,
        email: clientEmail || null,
        identification_number: clientIdent || null,
        address: clientAddress(clientStreet, clientCity),
        price_list_id: null,
        updated_at: new Date().toISOString()
      };

      await db.clients.put(newClient);
      setSelectedClientId(newId);
      
      setClientName('');
      setClientPhone('');
      setClientEmail('');
      setClientIdent('');
      setClientStreet('');
      setClientCity('');
      setShowNewClientModal(false);

      setToast({ message: `Client "${newClient.name}" registered successfully.`, type: 'success' });
    } catch (err: any) {
      console.error(err);
      setToast({ message: 'Failed to create local client: ' + err.message, type: 'error' });
    }
  };

  // Sync click
  const handleSyncNow = async () => {
    if (!isOnline) {
      setToast({ message: t('toastSyncWarningOnline'), type: 'error' });
      return;
    }
    
    setToast({ message: t('syncingDb'), type: 'success' });
    
    const [invoicePushRes, quotePushRes] = await Promise.all([pushLocalInvoices(), pushLocalQuotes()]);
    if (!invoicePushRes.success || !quotePushRes.success) {
      setToast({ message: [invoicePushRes.error, quotePushRes.error].filter(Boolean).join(' '), type: 'error' });
      setActiveTab('sync');
    }

    if (activeStore?.id) {
      const pullRes = await pullAllData(activeStore.id);
      if (pullRes.success) {
        if (invoicePushRes.error || quotePushRes.error) {
          setToast({ message: [invoicePushRes.error, quotePushRes.error].filter(Boolean).join(' '), type: 'error' });
          setActiveTab('sync');
        } else {
          setToast({ message: t('syncDocumentsSuccess', { invoices: invoicePushRes.count, quotes: quotePushRes.count }), type: 'success' });
        }
      } else {
        setToast({ message: t('syncFailed') + pullRes.error, type: 'error' });
      }
    }
  };

  // Settings Save
  const handleSaveSettings = async () => {
    await db.syncState.put({ key: 'printerPort', value: printerPort });
    await db.syncState.put({ key: 'apiUrl', value: apiUrl });
    await db.syncState.put({ key: 'store', value: activeStore });
    setToast({ message: 'Configuration saved successfully.', type: 'success' });
    setShowSettingsDrawer(false);
  };

  // Logout
  /**
   * Hand the terminal back.
   *
   * The signed-in user is cleared along with the token: a till is shared between
   * shifts, and leaving the record behind kept the previous cashier's name, role
   * and permission array on the machine until someone else finished signing in.
   * The cart stays on disk but is stamped with its owner, so only they get it
   * back. Confirmation belongs to the modal that calls this — a second native
   * `confirm` here asked twice and, wherever native dialogs are suppressed, made
   * the button do nothing at all.
   */
  const handleLogout = async () => {
    await db.syncState.delete('token');
    await db.syncState.delete('registerWaiver');
    await db.syncState.delete('user');
    await db.syncState.delete('store');
    await db.syncState.delete('stores');
    navigate('/');
  };

  /**
   * Send text to the receipt printer; a cash sale also pulses the drawer. A browser
   * build has no printer, so it only previews.
   */
  const printText = async (text: string, openDrawer = false) => {
    if (!isTauri() || !invoke) return;
    const payload = [...(openDrawer ? DRAWER_KICK : []), ...Array.from(new TextEncoder().encode(text))];
    await invoke('print_raw_escpos', { portPath: printerPort, payload });
  };

  const openRegisterAgain = async () => {
    await db.syncState.delete('registerWaiver');
    navigate('/');
  };

  // Database Reset
  const handleResetDb = async () => {
    if (heldRegister) {
      setShowResetConfirm(false);
      setToast({ message: t('resetBlockedByRegister'), type: 'error' });
      return;
    }
    await db.products.clear();
    await db.clients.clear();
    await db['tax-rates'].clear();
    await db.categories.clear();
    await db.pendingInvoices.clear();
    await db.syncState.clear();
    navigate('/');
  };

  // Receipt builder
  const getSelectedClient = () => {
    return clients.find(c => c.id === selectedClientId) || { name: t('receiptWalkInCustomer'), identification_number: null };
  };

  /**
   * Translations for the shared receipt builder. Kept together so the builder
   * itself stays free of i18n and can be asserted on directly.
   */
  const receiptLabels = (): ReceiptLabels => ({
    store: t('receiptStore'),
    invoice: t('receiptInvoice'),
    date: t('receiptDate'),
    cashier: t('receiptCashier'),
    client: t('receiptClient'),
    taxId: t('receiptTaxId'),
    item: t('receiptItem'),
    qty: t('receiptQty'),
    rate: t('receiptRate'),
    total: t('receiptTotal'),
    discount: t('receiptDiscount'),
    subtotal: t('subtotalLabel').toUpperCase(),
    totalAmount: t('receiptTotalAmount'),
    paymentMethod: t('receiptPaymentMethod'),
    thankYou: t('receiptThankYou'),
    poweredBy: t('receiptPoweredBy'),
    cai: t('receiptCai'),
    authorizedRange: t('receiptAuthorizedRange'),
    limitDate: t('receiptLimitDate'),
    finalConsumer: t('receiptFinalConsumer'),
    paid: t('receiptPaid'),
    balance: t('receiptBalance'),
    notes: t('receiptNotes'),
    provisional: t('receiptProvisional'),
    seller: t('receiptSeller'),
    tendered: t('receiptTendered'),
    change: t('receiptChange'),
  });

  const generateReceiptText = (invoiceReference: string, sequence?: any, isProvisional = false) => {
    const client = getSelectedClient();
    const nameByProductId = new Map(cart.map(item => [item.product.id, item.product.name]));
    const skuByProductId = new Map(cart.map(item => [item.product.id, item.product.sku]));

    return buildReceiptText({
      store: activeStore,
      reference: invoiceReference,
      issuedAt: new Date(),
      locale: getLanguage() === 'es' ? 'es-HN' : 'en-US',
      cashierName: currentUser?.name || t('receiptActiveRegister'),
      sellerName: selectedSeller?.name ?? null,
      clientName: documentClientName(typedClient, client.name),
      clientTaxId: documentClientTaxId(typedClient, client.identification_number),
      lines: totals.items.map((line: any) => ({
        name: nameByProductId.get(line.product_id) || line.sku || '',
        sku: skuByProductId.get(line.product_id) || line.sku || null,
        quantity: line.quantity,
        unit_price: line.unit_price,
        discount_amount: line.discount_amount,
        tax_amount: line.tax_amount,
        tax_rate_value: line.tax_rate_value,
      })),
      grossSubtotal: totals.grossSubtotal,
      discountAmount: totals.discountAmount,
      taxAmount: totals.taxAmount,
      total: totals.total,
      paymentMethodLabel: takingPayment ? (selectedPaymentMethod?.label || paymentMethod) : '',
      // The balance pair the renderer already prints when either figure is set,
      // so a receipt for money the till did not take says what is still owed.
      ...(takingPayment ? {} : { paidAmount: 0, balanceAmount: totals.total }),
      tenderedAmount: takingPayment && isCashSale && cashTendered.trim() !== '' ? Number(cashTendered) : null,
      changeAmount: takingPayment && isCashSale ? changeFor(totals.total, cashTendered) : null,
      sequence: sequence ?? null,
      isProvisional,
    }, receiptLabels());
  };

  const handleCheckoutSubmit = async () => {
    if (checkoutInFlightRef.current) return;
    if (cart.length === 0 || catalogIsForAnotherStore) return;
    if (!canSellHere) {
      setToast({ message: t('invoiceCreateNotPermitted'), type: 'error' });
      return;
    }
    if (!selectedClientId) {
      setToast({ message: t('billingClientRequired'), type: 'error' });
      setIsBillingDropdownOpen(true);
      return;
    }
    if (billingClientAwaitsApproval) {
      setToast({ message: t('clientAwaitingApprovalBlocked'), type: 'error' });
      setIsBillingDropdownOpen(true);
      return;
    }
    if (overDiscountedLines.length > 0) {
      setToast({ message: t('discountThresholdBlocked', { count: overDiscountedLines.length }), type: 'error' });
      return;
    }
    if (underCostLines.length > 0) {
      setToast({ message: t('typedPriceBelowCostBlocked', { count: underCostLines.length }), type: 'error' });
      return;
    }
    if (pinnedLines.length > 0) {
      setToast({ message: t('typedPriceNotPermittedBlocked', { count: pinnedLines.length }), type: 'error' });
      return;
    }
    if (creditRefusal) {
      setToast({ message: creditRefusalMessage(creditRefusal, t), type: 'error' });
      return;
    }
    if (registerRequiredForSale) {
      setToast({ message: t('registerRequiredForSale'), type: 'error' });
      return;
    }
    if (takingPayment && (!selectedPaymentMethod || !validCheckoutAccount)) {
      setToast({ message: t('paymentSelectionRequired'), type: 'error' });
      return;
    }

    if (isCashSale && changeFor(totals.total, cashTendered) === null) {
      setToast({ message: t('cashTenderedShort'), type: 'error' });
      return;
    }

    checkoutInFlightRef.current = true;
    setCheckoutBusy(true);

    try {
      const localProducts = await db.products.bulkGet(cart.map(item => item.product.id));
      const unsyncedInvoices = await db.pendingInvoices.where('is_synced').equals(0).toArray();
      const committedByProduct = new Map<string, number>();
      unsyncedInvoices.filter(invoice => invoice.id !== editingInvoiceId).forEach(invoice => {
        invoice.items.forEach(item => {
          committedByProduct.set(item.product_id, (committedByProduct.get(item.product_id) || 0) + item.quantity);
        });
      });

      const freshLevels = new Map<string, StockLevel>();
      cart.forEach((cartItem, index) => {
        const product = localProducts[index] || cartItem.product;
        freshLevels.set(product.id, {
          onHand: Number(product.quantity || 0),
          reserved: productReserved(product),
          committed: committedByProduct.get(product.id) || 0,
        });
      });

      const shortfalls = stockShortfalls(stockLinesFor(cart, localProducts), freshLevels);
      const refused = refusingShortfalls(shortfalls);

      if (refused.length > 0) {
        const stockErrors = refused.map(short => t('stockValidationItem', {
          name: short.name,
          available: short.available,
          requested: short.requested,
        }));
        const visibleErrors = stockErrors.slice(0, 3).join(' • ');
        const remaining = stockErrors.length - 3;
        setToast({
          message: `${t('stockValidationTitle')} ${visibleErrors}${remaining > 0 ? ` ${t('stockValidationMore', { count: remaining })}` : ''}`,
          type: 'error'
        });
        return;
      }

      // Units the store holds and another document has reserved. The web
      // refuses these and the push takes them; the figure here is as old as the
      // last sync and a reservation is released without this terminal hearing,
      // so the cashier is asked rather than refused — as a sale against a zero
      // stock figure already is.
      const held = reservedShortfalls(shortfalls);

      if (held.length > 0) {
        const names = held.map(short => short.name).slice(0, 3).join(', ');
        if (!window.confirm(t('stockReservedConfirm', { items: names }))) return;
      }

      const existingInvoice = editingInvoiceId ? await db.pendingInvoices.get(editingInvoiceId) : undefined;
      const invoiceId = editingInvoiceId || nextSaleKey();

      const invoiceData: PendingInvoice = {
        id: invoiceId,
        client_id: selectedClientId,
        store_id: activeStore.id,
        total: totals.total,
        tax_amount: totals.taxAmount,
        discount_amount: totals.discountAmount,
        price_list_id: selectedPriceListId || null,
        invoice_type_id: pushedInvoiceTypeId(saleType),
        tags: documentTags(saleTags),
        payment_method: takingPayment ? paymentMethod : '',
        payment_type: isCreditSale ? CREDIT : CASH,
        credit_days: isCreditSale ? creditDays : null,
        client_name: typedClient.client_name ?? null,
        client_tax_id: typedClient.client_tax_id ?? null,
        // No account is what makes the push omit the `payment` object, which is
        // how an unpaid sale reaches `/sync/pending-collections` for a cashier
        // to collect.
        payment_account_id: takingPayment ? selectedAccountId : null,
        cash_session_id: registerMode ? (existingInvoice?.cash_session_id || cashRegister?.id || null) : null,
        cash_tendered: takingPayment && isCashSale && cashTendered.trim() !== '' ? Number(cashTendered) : null,
        salesman_id: selectedSeller?.id ?? null,
        salesman_type: selectedSeller?.type ?? null,
        salesman_name: selectedSeller?.name ?? null,
        items: totals.items.map((tItem: any) => ({
          product_id: tItem.product_id,
          quantity: tItem.quantity,
          price: tItem.unit_price,
          tax_amount: tItem.tax_amount,
          tax_rate: tItem.tax_rate_value,
          tax_rate_id: tItem.tax_rate_id ?? null,
          discount_amount: tItem.discount_amount,
          total: tItem.total,
          price_list_id: tItem.price_list_id ?? null,
          sku: tItem.sku ?? null,
          name: cart.find(c => c.product.id === tItem.product_id)?.product.name ?? null,
          list_price: tItem.list_price ?? null,
          base_price: cart.find(c => c.product.id === tItem.product_id)?.product.base_price ?? null,
          applied_rules: tItem.applied_rules ?? [],
          manual_discount_type: manualDiscountTypeFor(cart.find(c => c.product.id === tItem.product_id)?.discountValue),
          manual_discount_value: cart.find(c => c.product.id === tItem.product_id)?.discountValue ?? null,
          typed_price: cart.find(c => c.product.id === tItem.product_id)?.typedPrice ?? null
        })),
        created_at: existingInvoice?.created_at || nowIso(),
        is_synced: 0,
        sync_status: 'pending',
        sync_error: null,
        sync_attempts: 0,
        last_sync_attempt_at: null
      };

      await db.pendingInvoices.put(invoiceData);
      if (editingInvoiceId) {
        resetCart();
        setEditingInvoiceId(null);
        setToast({ message: t('invoiceUpdatedSuccess'), type: 'success' });
        return;
      }

      // navigator.onLine only knows the interface is up, so an "online" push
      // can still fail. Either way the sale is already saved locally and the
      // customer gets a receipt; the document syncs on the next pass.
      let invoiceReference = invoiceData.id;
      let awaitingSync = !isOnline;
      let syncError: string | undefined;
      let sequence: any = null;

      if (isOnline) {
        const syncResult = await pushLocalInvoices(invoiceId);
        const mapping = syncResult.mappings?.[invoiceId];

        if (syncResult.success && mapping?.invoice_number) {
          invoiceReference = mapping.invoice_number;
          sequence = mapping.sequence ?? null;
          const warning = (syncResult as any).warnings?.find((entry: any) => entry?.local_id === invoiceId);
          if (warning?.message) syncError = warning.message;
        } else {
          awaitingSync = true;
          if (!syncResult.connectionError) syncError = syncResult.error;
        }
      }

      // Still waiting on a number means this is not a fiscal document yet, and
      // the paper has to say so rather than look like one.
      const text = generateReceiptText(invoiceReference, sequence, awaitingSync);
      setLastPrintedReceipt(text);
      let printFailed = false;

      if (isTauri() && invoke) {
        try {
          await printText(text, isCashSale);
          setToast({ message: 'Printed receipt to printer successfully.', type: 'success' });
        } catch (printErr: any) {
          console.error(printErr);
          printFailed = true;
          setToast({ 
            message: 'Tauri Print Error: ' + (printErr.message || printErr) + '. Saved invoice offline.', 
            type: 'error' 
          });
        }
      }

      if (syncError && !printFailed) {
        setToast({ message: syncError, type: 'error' });
      }

      setShowSuccessModal(true);
      resetCart();
      setEditingInvoiceId(null);
    } catch (err: any) {
      console.error(err);
      setToast({ message: 'Checkout transaction failed: ' + err.message, type: 'error' });
    } finally {
      checkoutInFlightRef.current = false;
      setCheckoutBusy(false);
    }
  };

  // Save active cart as a local offline customer Quote
  const handleCreateQuote = async () => {
    if (cart.length === 0) return;
    if (!canQuoteHere) {
      setToast({ message: t('quoteCreateNotPermitted'), type: 'error' });
      return;
    }
    if (billingClientAwaitsApproval) {
      setToast({ message: t('clientAwaitingApprovalBlocked'), type: 'error' });
      return;
    }
    if (overDiscountedLines.length > 0) {
      setToast({ message: t('discountThresholdBlocked', { count: overDiscountedLines.length }), type: 'error' });
      return;
    }
    if (underCostLines.length > 0) {
      setToast({ message: t('typedPriceBelowCostBlocked', { count: underCostLines.length }), type: 'error' });
      return;
    }
    if (quotePinnedLines.length > 0) {
      setToast({ message: t('typedPriceQuoteNotPermittedBlocked', { count: quotePinnedLines.length }), type: 'error' });
      return;
    }

    try {
      const quoteId = 'q-' + Date.now() + '-' + Math.random().toString(36).substring(2, 9);
      const validUntilDate = new Date();
      validUntilDate.setDate(validUntilDate.getDate() + QUOTE_VALIDITY_DAYS);

      const quoteData: LocalQuote = {
        id: quoteId,
        client_id: selectedClientId,
        store_id: activeStore.id,
        total: totals.total,
        tax_amount: totals.taxAmount,
        discount_amount: totals.discountAmount,
        price_list_id: selectedPriceListId || null,
        tags: documentTags(saleTags),
        items: totals.items.map((tItem: any) => ({
          product_id: tItem.product_id,
          quantity: tItem.quantity,
          price: tItem.unit_price,
          tax_amount: tItem.tax_amount,
          tax_rate: tItem.tax_rate_value,
          tax_rate_id: tItem.tax_rate_id ?? null,
          discount_amount: tItem.discount_amount,
          total: tItem.total,
          price_list_id: tItem.price_list_id ?? null,
          sku: tItem.sku ?? null,
          name: cart.find(c => c.product.id === tItem.product_id)?.product.name ?? null,
          list_price: tItem.list_price ?? null,
          base_price: cart.find(c => c.product.id === tItem.product_id)?.product.base_price ?? null,
          applied_rules: tItem.applied_rules ?? [],
          manual_discount_type: manualDiscountTypeFor(cart.find(c => c.product.id === tItem.product_id)?.discountValue),
          manual_discount_value: cart.find(c => c.product.id === tItem.product_id)?.discountValue ?? null,
          typed_price: cart.find(c => c.product.id === tItem.product_id)?.typedPrice ?? null
        })),
        created_at: nowIso(),
        updated_at: nowIso(),
        valid_until: validUntilDate.toISOString(),
        notes: quoteNotes || undefined,
        is_synced: 0,
        sync_status: 'pending',
        sync_error: null,
        sync_attempts: 0,
        last_sync_attempt_at: null,
      };

      await db.quotes.put(quoteData);

      // Same contract as a sale: try the server when there is a connection,
      // fall back to the local copy when there is not, and never leave the
      // register to report either outcome.
      let awaitingSync = !isOnline;
      if (isOnline) {
        const syncResult = await pushLocalQuotes();
        awaitingSync = !syncResult.success;
      }

      setToast(
        awaitingSync
          ? { message: t('documentSavedPendingSync'), type: isOnline ? 'error' : 'success' }
          : { message: t('toastQuoteCreatedSuccess'), type: 'success' },
      );
      resetCart();
      setQuoteNotes('');
    } catch (err: any) {
      console.error(err);
      setToast({ message: 'Quote creation failed: ' + err.message, type: 'error' });
    }
  };

  // Convert an existing Quote into an active Cart order
  const handleConvertQuoteToOrder = (quote: LocalQuote) => {
    try {
      // Clear current cart first
      setCart([]);
      
      // Load products from quote items
      quote.items.forEach(item => {
        db.products.get(item.product_id).then(prod => {
          if (prod) {
            setCart(prev => {
              const existing = prev.find(cartItem => cartItem.product.id === prod.id);
              if (existing) {
                return prev.map(cartItem =>
                  cartItem.product.id === prod.id
                    ? { ...cartItem, quantity: cartItem.quantity + item.quantity }
                    : cartItem
                );
              }
              return [...prev, { product: prod, quantity: item.quantity }];
            });
          }
        });
      });

      setSelectedClientId(quote.client_id);
      setActiveTab('checkout');
      setToast({ message: t('toastQuoteConverted'), type: 'success' });
    } catch (err: any) {
      console.error(err);
      setToast({ message: 'Failed to convert quote: ' + err.message, type: 'error' });
    }
  };

  // Edit and update client record in IndexedDB
  const handleEditClientSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingClient) return;

    try {
      const updatedClient: LocalClient = {
        ...editingClient,
        name: editClientName,
        phone: editClientPhone || null,
        email: editClientEmail || null,
        identification_number: editClientIdent || null,
        price_list_id: editClientPriceListId || null,
        updated_at: new Date().toISOString(),
        sync_status: 'pending'
      };

      await db.clients.put(updatedClient);
      setToast({ message: t('toastClientUpdated'), type: 'success' });
      setEditingClient(null);
      if (selectedClientDetails?.id === updatedClient.id) {
        setSelectedClientDetails(updatedClient);
      }
    } catch (err: any) {
      console.error(err);
      setToast({ message: 'Failed to update client: ' + err.message, type: 'error' });
    }
  };

  // Edit and update quote metadata in IndexedDB
  const handleEditQuoteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingQuote) return;

    try {
      const validUntilDate = new Date(editingQuote.created_at);
      validUntilDate.setDate(validUntilDate.getDate() + editQuoteValidityDays);

      const updatedQuote: LocalQuote = {
        ...editingQuote,
        valid_until: validUntilDate.toISOString(),
        notes: editQuoteNotes || undefined,
        updated_at: new Date().toISOString()
      };

      await db.quotes.put(updatedQuote);
      setToast({ message: t('toastQuoteUpdated'), type: 'success' });
      setEditingQuote(null);
      if (selectedQuoteDetails?.id === updatedQuote.id) {
        setSelectedQuoteDetails(updatedQuote);
      }
    } catch (err: any) {
      console.error(err);
      setToast({ message: 'Failed to update quote: ' + err.message, type: 'error' });
    }
  };

  return (
    <div className="relative h-screen bg-zinc-50 dark:bg-white dark:bg-zinc-950 text-zinc-900 dark:text-zinc-50 font-sans flex flex-col overflow-hidden transition-colors duration-200">
      {/* Background Glowing Effects */}
      <div className="absolute top-0 right-0 w-[40%] h-[35%] rounded-full bg-zinc-200/40 dark:bg-zinc-900/10 blur-[150px] pointer-events-none" />
      <div className="absolute bottom-0 left-0 w-[40%] h-[35%] rounded-full bg-zinc-200/40 dark:bg-zinc-900/10 blur-[150px] pointer-events-none" />

      {/* Top Header Bar */}
      <header className="z-10 flex items-center justify-between px-6 py-4 glass-panel border-b border-zinc-200 dark:border-zinc-900">
        <div className="flex items-center gap-3">
          <div className="w-12 h-12 rounded-2xl bg-zinc-950 dark:bg-white flex items-center justify-center border border-zinc-200 dark:border-zinc-800 text-white dark:text-zinc-950 shadow-sm">
            <img src="/logo.svg" className="w-full h-full object-contain" alt="Logo" />
          </div>
          <div>
            <h1 className="text-md font-bold tracking-tight text-zinc-900 dark:text-white flex items-center gap-1.5 leading-none font-sans">
              Hondukash
            </h1>
            <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-1 font-medium flex items-center gap-1">
              <Store className="w-3 h-3 text-zinc-500 dark:text-zinc-400 dark:text-zinc-400" />
              {activeStore?.name || 'Demonstration Register'} ({activeStore?.code || 'STA'})
            </p>
          </div>
        </div>

        {/* Action Controls Header */}
        <div className="flex items-center gap-4">
          {/* Theme Toggle Button */}
          <button
            onClick={toggleTheme}
            className="flex items-center justify-center w-8 h-8 rounded-lg bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 text-zinc-750 dark:text-zinc-300 transition cursor-pointer"
            title={theme === 'light' ? 'Switch to Dark Mode' : 'Switch to Light Mode'}
          >
            {theme === 'light' ? <Moon className="w-4.5 h-4.5" /> : <Sun className="w-4.5 h-4.5" />}
          </button>

          {/* Language Selector */}
          <button
            onClick={() => setLanguage(getLanguage() === 'es' ? 'en' : 'es')}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 text-xs font-semibold text-zinc-750 dark:text-zinc-300 transition cursor-pointer"
          >
            <Globe className="w-3.5 h-3.5 text-zinc-500 dark:text-zinc-400" />
            <span>{getLanguage().toUpperCase()}</span>
          </button>

          {/* Connection status indicator */}
          <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-xs font-semibold text-zinc-750 dark:text-zinc-300">
            {!isOnline ? (
              <>
                <WifiOff className="w-3.5 h-3.5 text-red-500" />
                <span className="text-red-500 dark:text-red-400">{t('offlineCache')}</span>
              </>
            ) : serverUnreachable ? (
              <>
                <WifiOff className="w-3.5 h-3.5 text-amber-500" />
                <span className="text-amber-600 dark:text-amber-400" title={dbCounts.lastSyncError || undefined}>{t('serverUnreachable')}</span>
              </>
            ) : (
              <>
                <Wifi className="w-3.5 h-3.5 text-emerald-500" />
                <span className="text-emerald-600 dark:text-emerald-400">{t('online')}</span>
              </>
            )}
          </div>

          {/* Sync Button */}
          <button
            onClick={handleSyncNow}
            disabled={hookSyncing || !isOnline}
            className="px-3.5 py-1.5 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 border border-zinc-200 dark:border-zinc-800 rounded-lg text-xs font-bold text-zinc-800 dark:text-zinc-200 flex items-center gap-1.5 cursor-pointer active:scale-95 transition"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-zinc-500 dark:text-zinc-400 ${hookSyncing ? 'animate-spin' : ''}`} />
            {hookSyncing ? '...' : t('syncCloud')}
            {dbCounts.pendingCount + dbCounts.pendingQuoteCount > 0 && (
              <span className="bg-red-500 text-white rounded-full text-[9px] w-4.5 h-4.5 flex items-center justify-center font-bold">
                {dbCounts.pendingCount + dbCounts.pendingQuoteCount}
              </span>
            )}
          </button>

          {registerMode && (
            heldRegister ? (
              <button
                onClick={() => setClosingRegister(heldRegister)}
                className="px-3 py-1.5 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 rounded-lg text-xs font-bold text-zinc-800 dark:text-zinc-200 flex items-center gap-1.5 cursor-pointer"
                title={t('registerCloseAction')}
              >
                <Wallet className="w-3.5 h-3.5 text-emerald-500" />
                <span>{heldRegister.drawer?.name || heldRegister.session_number}</span>
                <span className="text-zinc-400">·</span>
                <span className="text-red-600 dark:text-red-400">{t('registerCloseAction')}</span>
              </button>
            ) : registerWaiver?.session ? (
              <button
                onClick={openRegisterAgain}
                className="px-3 py-1.5 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 rounded-lg text-xs font-bold text-zinc-800 dark:text-zinc-200 flex items-center gap-1.5 cursor-pointer"
                title={registerWaiver.session.cashier_name || undefined}
              >
                <Wallet className="w-3.5 h-3.5 text-emerald-500" />
                <span>{t('registerSharedChip', { register: registerWaiver.session.drawer?.name || registerWaiver.session.session_number || '—' })}</span>
              </button>
            ) : (
              <button
                onClick={openRegisterAgain}
                className="px-3 py-1.5 bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-900 rounded-lg text-xs font-bold text-amber-800 dark:text-amber-300 flex items-center gap-1.5 cursor-pointer"
                title={t('registerNoneCashDisabled')}
              >
                <Lock className="w-3.5 h-3.5" />
                <span>{t('registerNoneChip')}</span>
              </button>
            )
          )}

          {/* What this terminal cannot do: a chip only while there is something to say. */}
          {hasReadinessFindings(readiness) && (
            <button
              type="button"
              onClick={() => setShowSettingsDrawer(true)}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 cursor-pointer transition border ${
                readiness.blocking.length > 0
                  ? 'bg-red-50 dark:bg-red-950/30 border-red-300 dark:border-red-900 text-red-700 dark:text-red-300'
                  : 'bg-amber-50 dark:bg-amber-950/30 border-amber-300 dark:border-amber-900 text-amber-800 dark:text-amber-300'
              }`}
              title={t('readinessTitle')}
            >
              <AlertCircle className="w-3.5 h-3.5" />
              <span>{readiness.blocking.length + readiness.narrowing.length}</span>
              <span>{t('readinessOpenDetails')}</span>
            </button>
          )}

          {/* Settings Trigger */}
          <button
            onClick={() => setShowSettingsDrawer(true)}
            className="p-2 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800 transition cursor-pointer text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:text-zinc-500 dark:text-zinc-400 dark:hover:text-white"
            title="Terminal Settings"
          >
            <Settings className="w-4 h-4" />
          </button>

          {/* Logout */}
          <div className="flex items-center gap-2 border-l border-zinc-200 dark:border-zinc-800 pl-4">
            <div className="text-right">
              <p className="text-xs font-semibold text-zinc-800 dark:text-zinc-200">{currentUser?.name || 'Cashier User'}</p>
              <p className="text-[10px] text-zinc-500 dark:text-zinc-400">{currentUser?.role || 'Operator'}</p>
            </div>
            <button
              onClick={() => setShowLogoutConfirm(true)}
              className="p-2 bg-red-50 dark:bg-red-950/20 border border-red-200 dark:border-red-900/30 rounded-lg text-red-600 dark:text-red-400 hover:bg-red-100 dark:hover:bg-red-950/50 transition cursor-pointer"
              title="Logout Cashier"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </header>

      {/* Main Split Window Area: Sidebar + Active Tab Content */}
      <div className="flex-1 flex overflow-hidden">
        
        {/* Navigation Sidebar */}
        <aside className="w-16 bg-white dark:bg-zinc-950 border-r border-zinc-200 dark:border-zinc-900 flex flex-col items-center justify-between py-6">
          <div className="flex flex-col gap-5 w-full items-center">
            {/* Checkout / POS tab */}
            <button
              onClick={() => setActiveTab('checkout')}
              className={`p-3 rounded-xl transition relative group cursor-pointer ${
                activeTab === 'checkout'
                  ? 'bg-zinc-950 text-white dark:bg-white dark:text-zinc-950 shadow-md'
                  : 'text-zinc-400 dark:text-zinc-500 hover:text-zinc-900 dark:hover:text-white hover:bg-zinc-50 dark:hover:bg-zinc-900/50'
              }`}
              aria-label={t('posRegister')} title={t('posRegister')}
            >
              <ShoppingBag className="w-5.5 h-5.5" />
              <span className="absolute left-18 px-2 py-1 bg-zinc-900 dark:bg-zinc-800 text-white text-[10px] font-bold rounded opacity-0 group-hover:opacity-100 transition whitespace-nowrap z-50 pointer-events-none">
                {t('posRegister')}
              </span>
            </button>

            {/* Products tab */}
            <button
              onClick={() => setActiveTab('products')}
              className={`p-3 rounded-xl transition relative group cursor-pointer ${
                activeTab === 'products'
                  ? 'bg-zinc-950 text-white dark:bg-white dark:text-zinc-950 shadow-md'
                  : 'text-zinc-400 dark:text-zinc-500 hover:text-zinc-900 dark:hover:text-white hover:bg-zinc-50 dark:hover:bg-zinc-900/50'
              }`}
              aria-label={t('productsCatalog')} title={t('productsCatalog')}
            >
              <Package className="w-5.5 h-5.5" />
              <span className="absolute left-18 px-2 py-1 bg-zinc-900 dark:bg-zinc-800 text-white text-[10px] font-bold rounded opacity-0 group-hover:opacity-100 transition whitespace-nowrap z-50 pointer-events-none">
                {t('productsCatalog')}
              </span>
            </button>

            {/* Clients tab */}
            <button
              onClick={() => setActiveTab('clients')}
              className={`p-3 rounded-xl transition relative group cursor-pointer ${
                activeTab === 'clients'
                  ? 'bg-zinc-950 text-white dark:bg-white dark:text-zinc-950 shadow-md'
                  : 'text-zinc-400 dark:text-zinc-500 hover:text-zinc-900 dark:hover:text-white hover:bg-zinc-50 dark:hover:bg-zinc-900/50'
              }`}
              aria-label={t('clientsDirectory')} title={t('clientsDirectory')}
            >
              <Users className="w-5.5 h-5.5" />
              <span className="absolute left-18 px-2 py-1 bg-zinc-900 dark:bg-zinc-800 text-white text-[10px] font-bold rounded opacity-0 group-hover:opacity-100 transition whitespace-nowrap z-50 pointer-events-none">
                {t('clientsDirectory')}
              </span>
            </button>

            {/* Invoices tab */}
            <button
              onClick={() => setActiveTab('invoices')}
              className={`p-3 rounded-xl transition relative group cursor-pointer ${
                activeTab === 'invoices'
                  ? 'bg-zinc-950 text-white dark:bg-white dark:text-zinc-950 shadow-md'
                  : 'text-zinc-400 dark:text-zinc-500 hover:text-zinc-900 dark:hover:text-white hover:bg-zinc-50 dark:hover:bg-zinc-900/50'
              }`}
              aria-label={t('completedInvoices')} title={t('completedInvoices')}
            >
              <Receipt className="w-5.5 h-5.5" />
              <span className="absolute left-18 px-2 py-1 bg-zinc-900 dark:bg-zinc-800 text-white text-[10px] font-bold rounded opacity-0 group-hover:opacity-100 transition whitespace-nowrap z-50 pointer-events-none">
                {t('completedInvoices')}
              </span>
            </button>

            {canCollect && (
              <button
                onClick={() => setActiveTab('collect')}
                className={`p-3 rounded-xl transition relative group cursor-pointer ${
                  activeTab === 'collect'
                    ? 'bg-zinc-950 text-white dark:bg-white dark:text-zinc-950 shadow-md'
                    : 'text-zinc-400 dark:text-zinc-500 hover:text-zinc-900 dark:hover:text-white hover:bg-zinc-50 dark:hover:bg-zinc-900/50'
                }`}
                aria-label={t('collectTitle')} title={t('collectTitle')}
              >
                <Wallet className="w-5.5 h-5.5" />
                <span className="absolute left-18 px-2 py-1 bg-zinc-900 dark:bg-zinc-800 text-white text-[10px] font-bold rounded opacity-0 group-hover:opacity-100 transition whitespace-nowrap z-50 pointer-events-none">
                  {t('collectTitle')}
                </span>
              </button>
            )}

            {/* Quotes tab */}
            <button
              onClick={() => setActiveTab('quotes')}
              className={`p-3 rounded-xl transition relative group cursor-pointer ${
                activeTab === 'quotes'
                  ? 'bg-zinc-950 text-white dark:bg-white dark:text-zinc-950 shadow-md'
                  : 'text-zinc-400 dark:text-zinc-500 hover:text-zinc-900 dark:hover:text-white hover:bg-zinc-50 dark:hover:bg-zinc-900/50'
              }`}
              aria-label={t('quotesCache')} title={t('quotesCache')}
            >
              <FileText className="w-5.5 h-5.5" />
              <span className="absolute left-18 px-2 py-1 bg-zinc-900 dark:bg-zinc-800 text-white text-[10px] font-bold rounded opacity-0 group-hover:opacity-100 transition whitespace-nowrap z-50 pointer-events-none">
                {t('quotesCache')}
              </span>
            </button>

            {/* Document sync tab */}
            <button
              onClick={() => setActiveTab('sync')}
              className={`p-3 rounded-xl transition relative group cursor-pointer ${
                activeTab === 'sync'
                  ? 'bg-zinc-950 text-white dark:bg-white dark:text-zinc-950 shadow-md'
                  : 'text-zinc-400 dark:text-zinc-500 hover:text-zinc-900 dark:hover:text-white hover:bg-zinc-50 dark:hover:bg-zinc-900/50'
              }`}
              aria-label={t('syncDocumentsTitle')} title={t('syncDocumentsTitle')}
            >
              <CloudCog className="w-5.5 h-5.5" />
              {queueSummary.unsent > 0 && (
                <span
                  className={`absolute top-0.5 right-0.5 min-w-4.5 h-4.5 px-1 rounded-full text-[9px] font-black leading-[18px] text-white ${
                    queueSummary.blocked > 0 ? 'bg-red-500' : 'bg-amber-500'
                  }`}
                >
                  {queueSummary.unsent > 99 ? '99+' : queueSummary.unsent}
                </span>
              )}
              <span className="absolute left-18 px-2 py-1 bg-zinc-900 dark:bg-zinc-800 text-white text-[10px] font-bold rounded opacity-0 group-hover:opacity-100 transition whitespace-nowrap z-50 pointer-events-none">
                {t('syncDocumentsTitle')}
              </span>
            </button>
          </div>

          {/* Database indicator in sidebar footer */}
          <div className="flex flex-col items-center gap-1.5">
            <div className="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse" title="Database Connected" />
            <Database className="w-4 h-4 text-zinc-500 dark:text-zinc-400 dark:text-zinc-400 dark:text-zinc-600" />
          </div>
        </aside>

        {/* Tab Content Panels */}
        <div className="flex-1 flex overflow-hidden">
          
          {/* TAB 1: CHECKOUT / REGISTER */}
          {/* A seller who may neither invoice nor quote has nothing usable on
              this screen: the push would refuse every document they completed,
              so the tab says why instead of taking a cart first. */}
          {activeTab === 'checkout' && permissionsKnown && !canSellHere && !canQuoteHere && (
            <div className="flex-1 flex items-center justify-center p-10">
              <div role="alert" className="max-w-md flex flex-col items-center gap-3 rounded-2xl border border-amber-300 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/40 px-6 py-8 text-center">
                <AlertCircle className="w-7 h-7 text-amber-600 dark:text-amber-400" />
                <h2 className="text-sm font-bold text-amber-800 dark:text-amber-300">{t('sellingNotPermittedTitle')}</h2>
                <p className="text-xs font-medium text-amber-700 dark:text-amber-400">{t('sellingNotPermittedBody')}</p>
              </div>
            </div>
          )}

          {activeTab === 'checkout' && (!permissionsKnown || canSellHere || canQuoteHere) && (
            <div className="flex-1 grid grid-cols-12 overflow-hidden w-full h-full">
              {/* Left Column: Catalog Search, category pills, and products grid */}
              <section className="col-span-8 flex flex-col border-r border-zinc-200 dark:border-zinc-900 bg-zinc-100/10 dark:bg-zinc-950/20 overflow-hidden">
                {/* Search bar & Filter */}
                <div className="p-4 border-b border-zinc-200 dark:border-zinc-900 flex gap-4 items-center">
                  <div className="relative flex-1">
                    <span className="absolute inset-y-0 left-0 flex items-center pl-3.5 text-zinc-500 dark:text-zinc-400">
                      <Search className="w-4 h-4" />
                    </span>
                    <input
                      type="text"
                      value={checkoutSearchInput}
                      onChange={(e) => setCheckoutSearchInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleCheckoutSearchEnter();
                        }
                      }}
                      ref={checkoutSearchRef}
                      aria-label={t('scanBarcodePlaceholder')}
                      className="w-full pl-10 pr-4 py-2.5 bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-xl text-zinc-800 dark:text-zinc-200 text-sm placeholder-zinc-400 dark:placeholder-zinc-500 focus:border-zinc-950 dark:focus:border-zinc-100 outline-none transition"
                      placeholder={t('scanBarcodePlaceholder')}
                    />
                    {checkoutSearchInput && (
                      <button
                        onClick={() => {
                          setCheckoutSearchInput('');
                          setCheckoutSearch('');
                        }}
                        className="absolute inset-y-0 right-0 pr-3.5 flex items-center text-zinc-500 dark:text-zinc-400 hover:text-zinc-850 dark:hover:text-white"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </div>

                {(checkoutSearchResult?.truncated || !checkoutSearch) && (
                  <div className="px-4 pt-2 -mb-2">
                    <p className="text-[10px] text-zinc-500 dark:text-zinc-400 italic">
                      {checkoutSearch ? t('showingFirst100Products') : t('showingStockedProducts')}
                    </p>
                  </div>
                )}


                {/* Product Grid Panel */}
                <div className="flex-1 overflow-y-auto p-4 scrollbar">
                  {checkoutProducts.length === 0 ? (
                    <div className="h-full flex flex-col items-center justify-center text-center gap-3 py-16">
                      <div className="p-4 rounded-full bg-zinc-100 dark:bg-zinc-100 dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800">
                        <BookOpen className="w-8 h-8 text-zinc-450 dark:text-zinc-500" />
                      </div>
                      <div>
                        <h3 className="text-zinc-750 dark:text-zinc-300 font-bold text-sm">{t('noProductsFound')}</h3>
                        <p className="text-zinc-500 dark:text-zinc-400 text-xs mt-1">{t('expandSearchOrSync')}</p>
                      </div>
                    </div>
                  ) : (
                    <div className="grid grid-cols-2 xl:grid-cols-3 gap-5">
                      {checkoutProducts.map((product) => {
                        return (
                          <button
                            key={product.id}
                            onClick={() => addToCart(product)}
                            className="group text-left glass-card rounded-2xl p-4 hover:border-zinc-200 dark:border-zinc-900 dark:hover:border-zinc-100 hover:shadow-md dark:hover:shadow-none active:scale-[0.98] transition duration-200 cursor-pointer flex flex-col justify-between h-[320px] overflow-hidden"
                          >
                            <div className="w-full h-44 rounded-xl overflow-hidden bg-zinc-100 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 flex items-center justify-center mb-3 p-2">
                              {getProductImageUrl(product) ? (
                                <img
                                  src={getProductImageUrl(product)!}
                                  alt={product.name}
                                  loading="lazy"
                                  className="w-full h-full object-contain transition-transform duration-200 group-hover:scale-105"
                                />
                              ) : (
                                <Package className="w-8 h-8 text-zinc-300 dark:text-zinc-700" />
                              )}
                            </div>
                            <div className="flex flex-col gap-1 w-full">
                              <div className="flex justify-between items-start gap-2">
                                <span className="text-[10px] font-bold text-zinc-750 dark:text-zinc-300 bg-zinc-100 dark:bg-zinc-800 px-2 py-0.5 rounded tracking-wide uppercase truncate border border-zinc-200 dark:border-zinc-700/50">
                                  {product.sku}
                                </span>
                                <span className="text-[9px] font-semibold text-zinc-500 dark:text-zinc-400">
                                  {t('stockLabel')}: {product.quantity ?? 0}
                                </span>
                              </div>
                              <h3 className="font-bold text-zinc-800 dark:text-zinc-200 text-sm mt-1.5 leading-snug line-clamp-2 group-hover:text-zinc-900 dark:group-hover:text-white transition">
                                {product.name}
                              </h3>
                              {product.description && (
                                <p className="text-[11px] text-zinc-500 dark:text-zinc-400 line-clamp-1 mt-0.5">
                                  {product.description}
                                </p>
                              )}
                            </div>

                            <div className="flex justify-between items-end border-t border-zinc-150 dark:border-zinc-800/80 pt-2 mt-2 w-full">
                              <span className="text-xs text-zinc-500 dark:text-zinc-400 font-medium">{t('priceLabel')}</span>
                              <span className="text-base font-extrabold text-zinc-900 dark:text-white font-sans">
                                {getProductDisplayPrice(product).toFixed(2)}
                              </span>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </section>

              {/* Right Column: Checkout Invoice Cart Builder */}
              <section className="col-span-4 flex flex-col border-l border-zinc-200 dark:border-zinc-900 bg-white dark:bg-zinc-950/40 overflow-hidden relative">
                {/* Header */}
                <div className="p-4 border-b border-zinc-200 dark:border-zinc-900 bg-zinc-50/50 dark:bg-zinc-950/25 flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Receipt className="w-5 h-5 text-zinc-750 dark:text-zinc-300" />
                    <div>
                      <h2 className="font-black text-sm text-zinc-800 dark:text-white tracking-tight uppercase">
                        {editingInvoiceId ? t('editingInvoiceTitle') : t('registerCheckoutHeader')}
                      </h2>
                      {editingInvoiceId && <p className="text-[9px] font-mono text-orange-600 dark:text-orange-400 max-w-[210px] truncate">{editingInvoiceId}</p>}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {editingInvoiceId && (
                      <button onClick={clearCart} className="text-[10px] font-bold text-red-600 dark:text-red-400 hover:underline">
                        {t('cancelEditButton')}
                      </button>
                    )}
                    <span className="text-[10px] uppercase font-bold text-zinc-750 dark:text-zinc-300 bg-zinc-100 dark:bg-zinc-800 px-2 py-0.5 rounded border border-zinc-200 dark:border-zinc-700 font-sans">
                      {cart.reduce((sum, item) => sum + item.quantity, 0)} items
                    </span>
                    <div className="relative" ref={cartMenuRef}>
                      <button
                        type="button"
                        onClick={() => setCartMenuOpen(open => !open)}
                        aria-haspopup="menu"
                        aria-expanded={cartMenuOpen}
                        aria-label={t('cartActionsLabel')}
                        className="p-1.5 rounded-lg text-zinc-500 dark:text-zinc-400 hover:bg-zinc-150 dark:hover:bg-zinc-800 hover:text-zinc-800 dark:hover:text-zinc-100 transition cursor-pointer"
                      >
                        <MoreVertical className="w-4 h-4" />
                      </button>
                      {cartMenuOpen && (
                        <div
                          role="menu"
                          className="absolute right-0 top-full mt-1 z-30 min-w-[190px] rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 shadow-lg overflow-hidden"
                        >
                          <button
                            type="button"
                            role="menuitem"
                            disabled={cart.length === 0 || !canQuoteHere || underCostLines.length > 0 || quotePinnedLines.length > 0}
                            title={canQuoteHere ? undefined : t('quoteCreateNotPermitted')}
                            onClick={() => { setCartMenuOpen(false); handleCreateQuote(); }}
                            className="w-full px-3 py-2.5 flex items-center gap-2 text-xs font-bold text-zinc-800 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-900 disabled:opacity-40 disabled:cursor-not-allowed transition cursor-pointer text-left"
                          >
                            <FileText className="w-3.5 h-3.5 shrink-0" />
                            {t('saveQuoteButton')}
                          </button>
                          {permissionsKnown && !canQuoteHere && (
                            <p role="status" className="px-3 pb-2 text-[10px] font-medium text-amber-700 dark:text-amber-400">
                              {t('quoteCreateNotPermitted')}
                            </p>
                          )}
                          <button
                            type="button"
                            role="menuitem"
                            disabled={cart.length === 0}
                            onClick={() => { setCartMenuOpen(false); holdCurrentCart(); }}
                            className="w-full px-3 py-2.5 flex items-center gap-2 text-xs font-bold text-zinc-800 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-900 disabled:opacity-40 disabled:cursor-not-allowed transition cursor-pointer text-left"
                          >
                            <Clock3 className="w-3.5 h-3.5 shrink-0" />
                            {t('holdCart')}
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            disabled={!lastRemovedLine}
                            onClick={() => { setCartMenuOpen(false); undoRemoveLine(); }}
                            className="w-full px-3 py-2.5 flex items-center gap-2 text-xs font-bold text-zinc-800 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-900 disabled:opacity-40 disabled:cursor-not-allowed transition cursor-pointer text-left"
                          >
                            <ArrowLeft className="w-3.5 h-3.5 shrink-0" />
                            {t('undoRemoveLine')}
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            disabled={cart.length === 0}
                            onClick={() => {
                              setCartMenuOpen(false);
                              if (window.confirm(t('clearCartConfirm'))) clearCart();
                            }}
                            className="w-full px-3 py-2.5 flex items-center gap-2 text-xs font-bold text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 disabled:opacity-40 disabled:cursor-not-allowed transition cursor-pointer text-left border-t border-zinc-200 dark:border-zinc-800"
                          >
                            <Trash2 className="w-3.5 h-3.5 shrink-0" />
                            {t('emptyCartAction')}
                          </button>

                          {heldCarts.length > 0 && (
                            <div className="border-t border-zinc-200 dark:border-zinc-800">
                              <p className="px-3 pt-2 pb-1 text-[9px] uppercase tracking-wider font-bold text-zinc-500 dark:text-zinc-400">
                                {t('heldCarts')}
                              </p>
                              {heldCarts.map((held: any) => (
                                <div key={held.id} className="flex items-stretch">
                                  <button
                                    type="button"
                                    role="menuitem"
                                    onClick={() => { setCartMenuOpen(false); resumeHeldCart(held.id); }}
                                    className="flex-1 px-3 py-2 flex flex-col gap-0.5 text-left hover:bg-zinc-100 dark:hover:bg-zinc-900 transition cursor-pointer"
                                  >
                                    <span className="text-[11px] font-bold text-zinc-800 dark:text-zinc-200 truncate">
                                      {held.typedClientName || held.clientName || t('receiptWalkInCustomer')}
                                    </span>
                                    <span className="text-[9px] font-mono text-zinc-500 dark:text-zinc-400">
                                      {held.items.length} · {Number(held.total ?? 0).toFixed(2)} · {new Date(held.heldAt).toLocaleTimeString()}
                                    </span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => discardHeldCart(held.id)}
                                    aria-label={t('discardHeldCart')}
                                    title={t('discardHeldCart')}
                                    className="px-2.5 text-zinc-400 hover:text-red-500 transition cursor-pointer"
                                  >
                                    <X className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </div>

                {/* Billing selection / Customer select panel */}
                <div className="p-3 bg-zinc-50/30 dark:bg-zinc-950/20 border-b border-zinc-200 dark:border-zinc-900 grid grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)_auto] items-end gap-2">
                    <div className="min-w-0 flex flex-col gap-1 relative" ref={dropdownRef}>
                      <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">{t('billingClientLabel') || 'Cliente de Facturación'}</label>
                      {(() => {
                        const currentClient = clients.find(c => c.id === selectedClientId) || { name: t('billingClientNone'), identification_number: null };
                        return (
                          <>
                            {/* Trigger Button */}
                            <button
                              type="button"
                              onClick={() => {
                                setIsBillingDropdownOpen(!isBillingDropdownOpen);
                                setBillingSearchQuery('');
                              }}
                              className="w-full flex items-center justify-between bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-lg py-2 px-3 text-zinc-800 dark:text-zinc-200 text-xs font-semibold focus:border-zinc-950 dark:focus:border-zinc-100 outline-none cursor-pointer transition text-left"
                            >
                              <span className="truncate">
                                {isCounterSale
                                  ? `${t('counterSaleOption')}${typedClient.client_name ? `: ${typedClient.client_name}` : ''}`
                                  : `${currentClient.name}${currentClient.identification_number ? ` (${currentClient.identification_number})` : ''}`}
                              </span>
                              <ChevronDown className="w-4 h-4 text-zinc-400 flex-shrink-0" />
                            </button>

                            {/* Dropdown Panel */}
                            {isBillingDropdownOpen && (
                              <div className="absolute z-50 left-0 right-0 top-full mt-1 bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-lg shadow-lg overflow-hidden flex flex-col">
                                {/* Search Input */}
                                <div className="relative border-b border-zinc-200 dark:border-zinc-900 bg-zinc-50/50 dark:bg-zinc-950/25 flex items-center">
                                  <Search className="absolute left-3 w-3.5 h-3.5 text-zinc-400 pointer-events-none" />
                                  <input
                                    ref={billingInputRef}
                                    type="text"
                                    value={billingSearchQuery}
                                    onChange={(e) => setBillingSearchQuery(e.target.value)}
                                    placeholder={t('searchClientsPlaceholder') || 'Buscar cliente...'}
                                    className="w-full bg-transparent py-2 pl-9 pr-8 text-xs text-zinc-800 dark:text-zinc-200 outline-none placeholder-zinc-400"
                                  />
                                  {billingSearchQuery && (
                                    <button
                                      type="button"
                                      onClick={() => setBillingSearchQuery('')}
                                      className="absolute right-3 text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-300 transition"
                                    >
                                      <X className="w-3.5 h-3.5" />
                                    </button>
                                  )}
                                </div>

                                {/* Client List */}
                                <div className="max-h-60 overflow-y-auto scrollbar">
                                  {anchorClient && billingSearchQuery.trim() === '' && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setSelectedClientId(anchorClient.id);
                                        setIsBillingDropdownOpen(false);
                                      }}
                                      className={`w-full flex items-center justify-between text-left py-2 px-3 hover:bg-zinc-50 dark:hover:bg-zinc-900/60 cursor-pointer transition border-b border-zinc-100/50 dark:border-zinc-900/30 ${
                                        isCounterSale ? 'bg-zinc-50/80 dark:bg-zinc-900/40' : ''
                                      }`}
                                    >
                                      <div className="flex-1 min-w-0 pr-2">
                                        <div className="font-bold text-xs text-zinc-800 dark:text-zinc-200 truncate">
                                          {t('counterSaleOption')}
                                        </div>
                                        <div className="text-[9px] text-zinc-550 dark:text-zinc-500 font-semibold mt-0.5 font-sans truncate">
                                          {t('counterSaleOptionHint', { client: anchorClient.name ?? '' })}
                                        </div>
                                      </div>
                                      {isCounterSale && (
                                        <Check className="w-3.5 h-3.5 text-emerald-500 flex-shrink-0" />
                                      )}
                                    </button>
                                  )}
                                  {filteredBillingClients.length === 0 ? (
                                    <div className="py-4 px-3 text-center text-xs text-zinc-550 dark:text-zinc-500">
                                      {t('noMatchingClients') || 'No se encontraron clientes'}
                                    </div>
                                  ) : (
                                    filteredBillingClients
                                      .filter(c => !(anchorClient && billingSearchQuery.trim() === '' && c.id === anchorClient.id))
                                      .map((c) => (
                                      <button
                                        type="button"
                                        key={c.id}
                                        onClick={() => {
                                          setSelectedClientId(c.id);
                                          setIsBillingDropdownOpen(false);
                                        }}
                                        className={`w-full flex items-center justify-between text-left py-2 px-3 hover:bg-zinc-50 dark:hover:bg-zinc-900/60 cursor-pointer transition border-b border-zinc-100/50 dark:border-zinc-900/30 last:border-b-0 ${
                                          c.id === selectedClientId ? 'bg-zinc-50/80 dark:bg-zinc-900/40' : ''
                                        }`}
                                      >
                                        <div className="flex-1 min-w-0 pr-2">
                                          <div className="font-bold text-xs text-zinc-800 dark:text-zinc-200 truncate">
                                            {c.name}
                                          </div>
                                          <div className="flex flex-wrap gap-x-2 gap-y-0.5 text-[9px] text-zinc-550 dark:text-zinc-500 font-semibold mt-0.5 font-sans">
                                            {c.identification_number && (
                                              <span className="bg-zinc-100 dark:bg-zinc-900/80 px-1 rounded text-zinc-650 dark:text-zinc-400">
                                                RTN: {c.identification_number}
                                              </span>
                                            )}
                                            {c.phone && <span>📞 {c.phone}</span>}
                                            {c.email && <span className="truncate">✉️ {c.email}</span>}
                                          </div>
                                        </div>
                                        {c.id === selectedClientId && (
                                          <Check className="w-3.5 h-3.5 text-emerald-500 flex-shrink-0" />
                                        )}
                                      </button>
                                    ))
                                  )}
                                </div>
                              </div>
                            )}
                          </>
                        );
                      })()}
                    </div>
                    <button
                      onClick={() => setShowNewClientModal(true)}
                      className="col-start-3 row-start-1 p-2 bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-900 dark:hover:bg-zinc-800 text-zinc-750 dark:text-zinc-300 border border-zinc-200 dark:border-zinc-800 rounded-lg transition cursor-pointer"
                      aria-label={t('registerNewCustomerButton')} title={t('registerNewCustomerButton')}
                    >
                      <UserPlus className="w-4 h-4" />
                    </button>
                  {isCounterSale && (
                    <div className="col-span-3 grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)] gap-2">
                      <div className="min-w-0 flex flex-col gap-1">
                        <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">{t('typedClientNameLabel')}</label>
                        <input
                          type="text"
                          maxLength={TYPED_NAME_MAX}
                          value={typedClientName}
                          onChange={(e) => setTypedClientName(e.target.value)}
                          placeholder={t('typedClientNamePlaceholder')}
                          className="w-full bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-lg py-2 px-3 text-zinc-800 dark:text-zinc-200 text-xs font-semibold focus:border-zinc-950 dark:focus:border-zinc-100 outline-none transition"
                        />
                      </div>
                      <div className="min-w-0 flex flex-col gap-1">
                        <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">{t('taxIdLabel')}</label>
                        <input
                          type="text"
                          maxLength={TYPED_TAX_ID_MAX}
                          value={typedClientTaxId}
                          onChange={(e) => setTypedClientTaxId(e.target.value)}
                          className="w-full bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-lg py-2 px-3 text-zinc-800 dark:text-zinc-200 text-xs font-semibold focus:border-zinc-950 dark:focus:border-zinc-100 outline-none transition"
                        />
                      </div>
                      <p className="col-span-2 text-[10px] text-zinc-550 dark:text-zinc-500 leading-snug">
                        {t('counterSaleBilledTo', { client: anchorClient?.name ?? '' })}
                      </p>
                    </div>
                  )}
                  {invoicePriceListLayerEnabled && activePriceLists.length > 0 && (
                    <div className="min-w-0 flex flex-col gap-1 col-start-2 row-start-1">
                      <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">{t('priceListLabel') || 'Lista de Precios'}</label>
                      <select
                        value={selectedPriceListId}
                        onChange={(e) => { priceListTouchedRef.current = true; setSelectedPriceListId(e.target.value); }}
                        className="w-full bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-lg py-2 px-3 text-zinc-800 dark:text-zinc-200 text-xs font-semibold focus:border-zinc-950 dark:focus:border-zinc-100 outline-none cursor-pointer transition"
                      >
                        <option value="">{t('defaultPriceListOption') || 'Precio General'}</option>
                        {activePriceLists.map(pl => (
                          <option key={pl.id} value={pl.id}>
                            {pl.name}{pl.is_default ? ` (${t('priceListDefaultSuffix')})` : ''}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>

                {/* Cart list panel */}
                <div className="flex-1 shrink-[4] min-h-0 overflow-y-auto p-3 space-y-2.5 scrollbar">
                  {cart.length === 0 ? (
                    <div className="h-full flex flex-col items-center justify-center py-20 text-center">
                      <div className="w-12 h-12 rounded-full bg-zinc-100 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 flex items-center justify-center mb-3">
                        <ShoppingBag className="w-5 h-5 text-zinc-500 dark:text-zinc-400 dark:text-zinc-400 dark:text-zinc-650" />
                      </div>
                      <div className="text-center">
                        <h4 className="text-zinc-550 dark:text-zinc-500 dark:text-zinc-400 font-bold text-xs">{t('cartIsEmpty')}</h4>
                        <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-1">{t('selectProductsFromCatalog')}</p>
                      </div>
                    </div>
                  ) : (
                    cart.map((item) => (
                      <div
                        key={item.product.id}
                        className="flex flex-col gap-1.5 p-3 rounded-xl bg-white dark:bg-zinc-900/40 border border-zinc-200 dark:border-zinc-800 hover:border-zinc-350 dark:hover:border-zinc-700 transition shadow-sm dark:shadow-none"
                      >
                      <div className="flex items-center justify-between">
                        <div className="flex-1 min-w-0 pr-2 flex flex-col gap-0.5">
                          <span className="font-bold text-zinc-800 dark:text-zinc-200 text-xs line-clamp-1">{item.product.name}</span>
                          <span className="text-[10px] text-zinc-550 dark:text-zinc-500 dark:text-zinc-400 font-semibold font-sans">
                            {t('perUnitPrice', { price: cartLineFigures(item).unitPrice.toFixed(2) })}
                          </span>
                          {(() => {
                            const computedItem = totals.items?.find((ti: any) => ti.product_id === item.product.id);
                            if (computedItem?.below_cost) {
                              return (
                                <span className="text-[9px] font-bold text-red-500 bg-red-50 dark:bg-red-950/20 dark:text-red-400 px-1.5 py-0.5 rounded border border-red-200 dark:border-red-900/50 self-start mt-0.5">
                                  ⚠️ {t('belowCostWarning')}
                                </span>
                              );
                            }
                            return null;
                          })()}
                          {(() => {
                            const available = lineAvailableStock(item);
                            if (available === null || item.quantity <= available) return null;
                            return (
                              <span className="text-[9px] font-bold text-amber-700 bg-amber-50 dark:bg-amber-950/20 dark:text-amber-400 px-1.5 py-0.5 rounded border border-amber-200 dark:border-amber-900/50 self-start mt-0.5">
                                ⚠️ {t('stockLineShort', { available, requested: item.quantity })}
                              </span>
                            );
                          })()}
                        </div>

                        {/* Quantity controls */}
                        <div className="flex items-center gap-2">
                          <div className="flex items-center bg-zinc-50 dark:bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-lg p-1">
                            <button
                              onClick={() => updateQuantity(item.product.id, -1)}
                              aria-label={t('decreaseQuantity')}
                              title={t('decreaseQuantity')}
                              className="p-0.5 hover:bg-zinc-205 dark:hover:bg-zinc-900 rounded text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white transition cursor-pointer"
                            >
                              <Minus className="w-3 h-3" />
                            </button>
                            <input
                              type="text"
                              inputMode="numeric"
                              value={quantityDrafts[item.product.id] ?? String(item.quantity)}
                              onChange={event => setLineQuantity(item.product.id, event.target.value)}
                              onBlur={() => clearQuantityDraft(item.product.id)}
                              onFocus={event => event.target.select()}
                              aria-label={t('quantityLabel')}
                              title={t('quantityLabel')}
                              className="w-10 mx-1 bg-transparent text-center text-xs font-extrabold font-sans text-zinc-800 dark:text-zinc-200 rounded outline-none focus:ring-1 focus:ring-zinc-900 dark:focus:ring-zinc-100"
                            />
                            <button
                              onClick={() => addToCart(item.product)}
                              aria-label={t('increaseQuantity')}
                              title={t('increaseQuantity')}
                              className="p-0.5 hover:bg-zinc-205 dark:hover:bg-zinc-900 rounded text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white transition cursor-pointer"
                            >
                              <Plus className="w-3 h-3" />
                            </button>
                          </div>

                          <div className="text-right w-16">
                            <span className="font-extrabold text-xs text-zinc-900 dark:text-white font-sans">
                              {cartLineFigures(item).lineTotal.toFixed(2)}
                            </span>
                          </div>

                          <button
                            onClick={() => removeFromCart(item.product.id)}
                            aria-label={t('removeLine')}
                            title={t('removeLine')}
                            className="p-1 bg-red-50 dark:bg-red-950/15 border border-red-200 dark:border-red-900/35 text-red-550 dark:text-red-400 hover:bg-red-100 dark:hover:bg-red-950/30 rounded transition cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      {(showLinePriceList || discountUiEnabled || priceEditingOffered) && (
                        <div className="flex items-end gap-2 pt-0.5">
                          {priceEditingOffered && (
                            <label className="flex-1 min-w-0 flex flex-col gap-1">
                              <span className="flex items-baseline justify-between gap-2 text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">
                                {t('typedPriceLabel')}
                                {item.typedPrice !== undefined && (
                                  <button
                                    type="button"
                                    onClick={() => { clearPriceDraft(item.product.id); setLineTypedPrice(item.product.id, null); }}
                                    title={t('typedPriceRestore')}
                                    aria-label={t('typedPriceRestore')}
                                    className="flex items-center gap-1 font-bold text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                                  >
                                    {t('typedPriceManual')}
                                    <X className="w-2.5 h-2.5" />
                                  </button>
                                )}
                              </span>
                              <input
                                type="text"
                                inputMode="decimal"
                                value={priceDrafts[item.product.id] ?? linePriceField(item).toFixed(2)}
                                onChange={event => setPriceDraft(item.product.id, event.target.value)}
                                onFocus={event => event.target.select()}
                                onBlur={() => commitPriceDraft(item.product.id)}
                                onKeyDown={event => {
                                  if (event.key === 'Enter') {
                                    event.preventDefault();
                                    commitPriceDraft(item.product.id);
                                  }
                                  if (event.key === 'Escape') clearPriceDraft(item.product.id);
                                }}
                                aria-label={t('typedPriceLabel')}
                                title={t('typedPriceLabel')}
                                className={`w-full min-w-0 px-2 py-1 bg-zinc-50 dark:bg-zinc-950 border rounded-md text-[11px] font-bold text-right text-zinc-700 dark:text-zinc-350 focus:border-zinc-950 dark:focus:border-zinc-100 outline-none transition ${item.typedPrice !== undefined ? 'border-blue-400 dark:border-blue-800' : 'border-zinc-200 dark:border-zinc-900'}`}
                              />
                            </label>
                          )}

                          {showLinePriceList && (
                            <label className="flex-1 min-w-0 flex flex-col gap-1">
                              <span className="text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">
                                {t('linePriceListLabel')}
                              </span>
                              <select
                                value={item.priceListId ?? ''}
                                onChange={(e) => setLinePriceList(item.product.id, e.target.value)}
                                className="w-full min-w-0 px-2 py-1 bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-md text-[11px] font-bold text-zinc-700 dark:text-zinc-350 focus:border-zinc-950 dark:focus:border-zinc-100 outline-none cursor-pointer transition"
                              >
                                <option value="">{t('linePriceListInherit')}</option>
                                <option value={ITEM_PRICE_LIST_NONE}>{t('linePriceListDetail')}</option>
                                {activePriceLists.map(pl => (
                                  <option key={pl.id} value={pl.id}>{pl.name}</option>
                                ))}
                              </select>
                            </label>
                          )}

                          {discountUiEnabled && (
                            <label className="flex-1 min-w-0 flex flex-col gap-1">
                              <span className="flex items-baseline justify-between gap-2 text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">
                                {t('discountLabel')}
                                {(() => {
                                  const computedItem = totals.items?.find((ti: any) => ti.product_id === item.product.id);
                                  if (computedItem?.discount_amount > 0) {
                                    return (
                                      <span className="font-bold text-red-500 dark:text-red-400 tabular-nums">
                                        -{computedItem.discount_amount.toFixed(2)}
                                      </span>
                                    );
                                  }
                                  return null;
                                })()}
                              </span>
                              {discountType === 'percentage' ? (
                                <select
                                  value={item.discountValue || 0}
                                  onChange={(e) => setLineDiscount(item.product.id, Number(e.target.value))}
                                  className="w-full min-w-0 px-2 py-1 bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-md text-[11px] font-bold text-zinc-700 dark:text-zinc-350 focus:border-zinc-950 dark:focus:border-zinc-100 outline-none cursor-pointer transition"
                                >
                                  <option value={0}>{t('discountNone')}</option>
                                  {allowedDiscountRates.map(rate => (
                                    <option key={rate} value={rate}>{rate}%</option>
                                  ))}
                                </select>
                              ) : (
                                <input
                                  type="number"
                                  min="0"
                                  step="0.01"
                                  value={item.discountValue || ''}
                                  onChange={(e) => setLineDiscount(item.product.id, Math.max(0, parseFloat(e.target.value) || 0))}
                                  placeholder="0.00"
                                  className="w-full min-w-0 px-2 py-1 bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-md text-[11px] font-bold text-right text-zinc-700 dark:text-zinc-350 focus:border-zinc-950 dark:focus:border-zinc-100 outline-none transition"
                                />
                              )}
                            </label>
                          )}
                        </div>
                      )}
                      </div>
                    ))
                  )}
                </div>

                {/* Calculations Block */}
                <div className="p-3 border-t border-zinc-200 dark:border-zinc-900 bg-zinc-50/50 dark:bg-zinc-950/80 flex flex-col gap-3 min-h-0 max-h-[70%]">
                  {/* Amount due — pinned, so choosing how to take payment never scrolls it away */}
                  <div className="shrink-0 flex flex-col gap-1.5 border-t border-b border-zinc-200 dark:border-zinc-800/60 py-3 font-sans text-xs">
                    <div className="flex justify-between text-zinc-500 dark:text-zinc-400 font-medium">
                      <span>{t('subtotalLabel')}</span>
                      <span>{totals.subtotal.toFixed(2)}</span>
                    </div>
                    {totals.discountAmount > 0 && (
                      <div className="flex justify-between text-red-500 dark:text-red-400 font-medium">
                        <span>{t('discountLabel')}</span>
                        <span>-{totals.discountAmount.toFixed(2)}</span>
                      </div>
                    )}
                    <div className="flex justify-between text-zinc-500 dark:text-zinc-400 font-medium">
                      <span>{t('taxAmountLabel')}</span>
                      <span>{totals.taxAmount.toFixed(2)}</span>
                    </div>
                    <div className="flex justify-between text-zinc-800 dark:text-zinc-100 text-sm font-extrabold pt-1 mt-1 border-t border-dashed border-zinc-200 dark:border-zinc-800">
                      <span>{t('totalInvoiceLabel')}</span>
                      <span className="text-lg font-black text-zinc-950 dark:text-white">{totals.total.toFixed(2)}</span>
                    </div>
                  </div>

                  <div className="flex-1 min-h-0 overflow-y-auto scrollbar flex flex-col gap-3">
                  {sellerSettings.enabled && (
                    <label className="flex flex-col gap-1.5 text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                      {t('sellerLabel')}
                      <select
                        value={sellerId}
                        disabled={!canPickSeller(sellerSettings)}
                        onChange={event => setSellerId(event.target.value)}
                        className="w-full rounded-lg border border-zinc-300 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-2 text-xs normal-case tracking-normal font-medium disabled:opacity-70"
                      >
                        <option value="">{t('sellerNone')}</option>
                        {sellerSettings.defaultForCurrentUser && !sellerSettings.sellers.some(option => option.id === sellerSettings.defaultForCurrentUser?.id) && (
                          <option value={sellerSettings.defaultForCurrentUser.id}>{sellerSettings.defaultForCurrentUser.name}</option>
                        )}
                        {sellerSettings.sellers.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
                      </select>
                    </label>
                  )}

                  {/* What kind of document this sale is. Offered only where the
                      tenant has more than one sellable type and this cashier
                      may raise it; the system invoice type is what a terminal
                      with one choice has always pushed. */}
                  {sellableTypes.length > 1 && (
                    <label className="flex flex-col gap-1.5 text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                      {t('invoiceTypeLabel')}
                      <select
                        value={saleType?.id ?? ''}
                        onChange={event => chooseInvoiceType(event.target.value)}
                        className="w-full rounded-lg border border-zinc-300 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-2 text-xs normal-case tracking-normal font-medium"
                      >
                        {sellableTypes.map(type => (
                          <option key={type.id} value={type.id}>{type.name}</option>
                        ))}
                      </select>
                      {saleType && !saleType.uses_sequences && (
                        <span className="text-[10px] font-medium normal-case tracking-normal text-zinc-500 dark:text-zinc-400">{t('invoiceTypeNoSequence')}</span>
                      )}
                    </label>
                  )}

                  {/* The document's tags. Offered only where a pricing rule on
                      this terminal keys on one, because a tag no rule answers
                      to prices nothing and the push stores it unread. */}
                  {offeredTags.length > 0 && (
                    <div className="flex flex-col gap-1.5">
                      <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">{t('documentTagsLabel')}</label>
                      <div className="flex flex-wrap gap-1.5">
                        {offeredTags.map(tag => (
                          <button
                            key={tag}
                            type="button"
                            aria-pressed={saleTags.includes(tag)}
                            onClick={() => toggleSaleTag(tag)}
                            className={`px-2.5 py-1 rounded-lg border text-[11px] font-bold cursor-pointer transition ${
                              saleTags.includes(tag)
                                ? 'bg-zinc-950 text-white border-zinc-950 dark:bg-white dark:text-zinc-950 dark:border-white'
                                : 'bg-white text-zinc-600 border-zinc-300 hover:border-zinc-400 dark:bg-zinc-900 dark:text-zinc-300 dark:border-zinc-800'
                            }`}
                          >
                            {tag}
                          </button>
                        ))}
                      </div>
                      <span className="text-[10px] font-medium normal-case tracking-normal text-zinc-500 dark:text-zinc-400">{t('documentTagsHint')}</span>
                    </div>
                  )}

                  {registerMode && !cashRegister && (
                    <p role="status" className="text-[11px] text-amber-700 dark:text-amber-400">{t('registerNoneCashDisabled')}</p>
                  )}

                  {/* When the customer pays. Offered only where the company has
                      terms and the seller holds `invoices:set_payment_type`;
                      everyone else sells on cash terms, as the push would. */}
                  {creditOffered && (
                  <div className="flex flex-col gap-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">{t('paymentTermLabel')}</label>
                    <div className="grid grid-cols-2 gap-2">
                      {([CASH, CREDIT] as PaymentType[]).map(term => (
                        <button
                          key={term}
                          onClick={() => setPaymentType(term)}
                          className={`py-2 px-1 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 border transition cursor-pointer ${paymentType === term
                            ? 'bg-zinc-950 text-white border-zinc-950 dark:bg-white dark:text-zinc-950'
                            : 'bg-white border-zinc-200 text-zinc-500 dark:bg-zinc-900 dark:border-zinc-800'}`}
                        >
                          {term === CASH ? <Wallet className="w-3.5 h-3.5" /> : <Clock3 className="w-3.5 h-3.5" />}
                          {term === CASH ? t('paymentTermCash') : t('paymentTermCredit')}
                        </button>
                      ))}
                    </div>
                  </div>
                  )}

                  {isCreditSale && (
                  <div className="flex flex-col gap-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                      {t('creditDaysLabel')}
                    </label>
                    {creditDaysAreOpen ? (
                      <input
                        type="number"
                        min="1"
                        max={creditTerms.maxTerm ?? undefined}
                        step="1"
                        inputMode="numeric"
                        value={creditDays ?? ''}
                        onChange={event => setCreditDays(event.target.value === '' ? null : Number(event.target.value))}
                        className="w-full rounded-lg border border-zinc-300 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-2 text-sm"
                      />
                    ) : (
                      <select
                        value={creditDays ?? ''}
                        disabled={offeredTerms.length <= 1}
                        onChange={event => setCreditDays(event.target.value === '' ? null : Number(event.target.value))}
                        className="w-full rounded-lg border border-zinc-300 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-2 text-xs font-medium disabled:opacity-70"
                      >
                        {offeredTerms.map(days => (
                          <option key={days} value={days}>{t('creditDaysOption', { days })}</option>
                        ))}
                      </select>
                    )}
                    <span className="text-[11px] font-bold text-zinc-700 dark:text-zinc-300">{t('creditDueDate', { date: creditDueDate })}</span>
                    {permissionsKnown && !mayChooseCreditDays(heldPermissions) && creditTerms.defaultTerm !== null && (
                      <span className="text-[11px] text-zinc-500 dark:text-zinc-400">{t('creditDaysHeldToDefault', { days: creditTerms.defaultTerm })}</span>
                    )}
                    {creditClient && creditBillingClient && creditBillingClient.id !== creditClient.id && (
                      <span className="text-[11px] text-zinc-500 dark:text-zinc-400">{t('creditBilledToParent', { client: creditBillingClient.name ?? '' })}</span>
                    )}
                    <p role="status" className="rounded-xl border border-sky-300 dark:border-sky-900 bg-sky-50 dark:bg-sky-950/40 px-3 py-2 text-[11px] font-bold text-sky-800 dark:text-sky-300">
                      {t('creditSaleUnpaidNotice', { date: creditDueDate })}
                    </p>
                    {/* The server settles the limit against unpaid invoices at
                        sync, not against the balance this terminal synced, so
                        the figure is an estimate and says so. */}
                    <p role="status" className="text-[11px] text-zinc-500 dark:text-zinc-400">
                      {creditAvailable === null
                        ? t('creditLimitNone')
                        : t('creditLimitEstimate', { available: creditAvailable.toFixed(2) })}
                    </p>
                  </div>
                  )}

                  {/* Payment Mode Selector — only for a user who may take the
                      money and has somewhere to put it. Without either, the
                      sale is recorded unpaid and collected later. */}
                  {creditTermsDropped && (
                    <p role="alert" className="rounded-xl border border-amber-300 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-[11px] font-bold text-amber-700 dark:text-amber-400">
                      {t('creditTermsDropped')}
                    </p>
                  )}

                  {!takingPayment && !isCreditSale && (
                    <p role="status" className="rounded-xl border border-sky-300 dark:border-sky-900 bg-sky-50 dark:bg-sky-950/40 px-3 py-2 text-[11px] font-bold text-sky-800 dark:text-sky-300">
                      {t('saleUnpaidNoPermission')}
                    </p>
                  )}

                  {takingPayment && (
                  <div className="flex flex-col gap-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">{t('paymentChannelLabel')}</label>
                    <div className="grid grid-cols-2 gap-2">
                      {availablePaymentMethods.map(method => (
                        <button
                          key={method.value}
                          onClick={() => { setPaymentMethod(method.value); setCheckoutAccountId(''); }}
                          className={`py-2 px-1 rounded-xl text-xs font-bold flex flex-col items-center justify-center gap-1 border transition cursor-pointer ${paymentMethod === method.value
                            ? 'bg-zinc-950 text-white border-zinc-950 dark:bg-white dark:text-zinc-950'
                            : 'bg-white border-zinc-200 text-zinc-500 dark:bg-zinc-900 dark:border-zinc-800'}`}
                        >
                          <CreditCard className="w-3.5 h-3.5" />
                          {method.label}
                        </button>
                      ))}
                      {availablePaymentMethods.length === 0 && (
                        <p role="alert" className="col-span-2 text-xs text-amber-600">{t('paymentSelectionRequired')}</p>
                      )}
                    </div>
                  </div>
                  )}


                  {takingPayment && selectedPaymentMethod && paymentMethod !== paymentConfig.cash_method && (
                    <label className="flex flex-col gap-2 text-xs text-zinc-500">
                      {t('checkoutDepositAccount')}
                      <select value={checkoutAccountId} onChange={event => setCheckoutAccountId(event.target.value)} className="w-full rounded-lg border border-zinc-300 bg-white p-2 dark:bg-zinc-900">
                        <option value="">{t('selectDepositAccount')}</option>
                        {accountsForMethod(paymentConfig, selectedPaymentMethod).map(account => <option key={account.id} value={account.id}>{account.label}</option>)}
                      </select>
                    </label>
                  )}

                  {isCashSale && cart.length > 0 && (
                    <label className="flex flex-col gap-1.5 text-xs text-zinc-500">
                      {t('cashTenderedLabel')}
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        inputMode="decimal"
                        value={cashTendered}
                        onChange={event => setCashTendered(event.target.value)}
                        placeholder={totals.total.toFixed(2)}
                        className="w-full rounded-lg border border-zinc-300 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-2 text-sm"
                      />
                      <span className={changeFor(totals.total, cashTendered) === null ? 'text-red-600 font-bold' : 'text-zinc-700 dark:text-zinc-300 font-bold'}>
                        {changeFor(totals.total, cashTendered) === null
                          ? t('cashTenderedShort')
                          : t('cashChangeDue', { amount: (changeFor(totals.total, cashTendered) ?? 0).toFixed(2) })}
                      </span>
                    </label>
                  )}

                  </div>

                  {/* Pinned below the scrolling middle, so the charge button is
                      always reachable and never covers the payment channels. */}
                  <div className="shrink-0 -mx-3 px-3 -mb-3 pb-3 pt-2 bg-zinc-50 dark:bg-zinc-950 border-t border-zinc-200 dark:border-zinc-900">
                    {catalogIsForAnotherStore && (
                      <div role="alert" className="mb-2 flex items-start gap-2 rounded-xl border border-amber-300 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-[11px] font-bold text-amber-700 dark:text-amber-400">
                        <AlertCircle className="w-4 h-4 shrink-0 mt-px" />
                        <span>{t('catalogForAnotherStore')}</span>
                      </div>
                    )}
                    {clockIsBehind && tenantCalendar.today && (
                      <div role="alert" className="mb-2 flex items-start gap-2 rounded-xl border border-amber-300 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-[11px] font-bold text-amber-700 dark:text-amber-400">
                        <AlertCircle className="w-4 h-4 shrink-0 mt-px" />
                        <span>{t('clockBehindBusinessDay', { date: tenantCalendar.today })}</span>
                      </div>
                    )}
                    {totals.failed && (
                      <div role="alert" className="mb-2 flex items-start gap-2 rounded-xl border border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950/40 px-3 py-2 text-[11px] font-bold text-red-700 dark:text-red-400">
                        <AlertCircle className="w-4 h-4 shrink-0 mt-px" />
                        <span>{t('priceCheckFailed')}</span>
                      </div>
                    )}
                    {overstockedLines.length > 0 && (
                      <div role="alert" className="mb-2 flex items-start gap-2 rounded-xl border border-amber-300 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-[11px] font-bold text-amber-700 dark:text-amber-400">
                        <AlertCircle className="w-4 h-4 shrink-0 mt-px" />
                        <span>{t('stockCartBlocked', { count: overstockedLines.length })}</span>
                      </div>
                    )}
                    {reservedLines.length > 0 && (
                      <div role="status" className="mb-2 flex items-start gap-2 rounded-xl border border-amber-300 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-[11px] font-bold text-amber-700 dark:text-amber-400">
                        <AlertCircle className="w-4 h-4 shrink-0 mt-px" />
                        <span>{t('stockReservedWarning', { count: reservedLines.length })}</span>
                      </div>
                    )}
                    {cart.length > 0 && !selectedClientId && (
                      <div role="alert" className="mb-2 flex items-start gap-2 rounded-xl border border-amber-300 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-[11px] font-bold text-amber-700 dark:text-amber-400">
                        <AlertCircle className="w-4 h-4 shrink-0 mt-px" />
                        <span>{t('billingClientRequired')}</span>
                      </div>
                    )}
                    {permissionsKnown && !canSellHere && (
                      <div role="alert" className="mb-2 flex items-start gap-2 rounded-xl border border-amber-300 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-[11px] font-bold text-amber-700 dark:text-amber-400">
                        <AlertCircle className="w-4 h-4 shrink-0 mt-px" />
                        <span>{t('invoiceCreateNotPermitted')}</span>
                      </div>
                    )}
                    {billingClientAwaitsApproval && (
                      <div role="alert" className="mb-2 flex items-start gap-2 rounded-xl border border-amber-300 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-[11px] font-bold text-amber-700 dark:text-amber-400">
                        <AlertCircle className="w-4 h-4 shrink-0 mt-px" />
                        <span>{t('clientAwaitingApprovalBlocked')}</span>
                      </div>
                    )}
                    {overDiscountedLines.length > 0 && (
                      <div role="alert" className="mb-2 flex items-start gap-2 rounded-xl border border-amber-300 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-[11px] font-bold text-amber-700 dark:text-amber-400">
                        <AlertCircle className="w-4 h-4 shrink-0 mt-px" />
                        <span>{t('discountThresholdBlocked', { count: overDiscountedLines.length })}</span>
                      </div>
                    )}
                    {underCostLines.length > 0 && (
                      <div role="alert" className="mb-2 flex items-start gap-2 rounded-xl border border-amber-300 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-[11px] font-bold text-amber-700 dark:text-amber-400">
                        <AlertCircle className="w-4 h-4 shrink-0 mt-px" />
                        <span>{t('typedPriceBelowCostBlocked', { count: underCostLines.length })}</span>
                      </div>
                    )}
                    {pinnedLines.length > 0 && (
                      <div role="alert" className="mb-2 flex items-start gap-2 rounded-xl border border-amber-300 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-[11px] font-bold text-amber-700 dark:text-amber-400">
                        <AlertCircle className="w-4 h-4 shrink-0 mt-px" />
                        <span>{t('typedPriceNotPermittedBlocked', { count: pinnedLines.length })}</span>
                      </div>
                    )}
                    {creditRefusal && (
                      <div role="alert" className="mb-2 flex items-start gap-2 rounded-xl border border-amber-300 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-[11px] font-bold text-amber-700 dark:text-amber-400">
                        <AlertCircle className="w-4 h-4 shrink-0 mt-px" />
                        <span>{creditRefusalMessage(creditRefusal, t)}</span>
                      </div>
                    )}
                    {registerRequiredForSale && (
                      <div role="alert" className="mb-2 flex items-start gap-2 rounded-xl border border-amber-300 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-[11px] font-bold text-amber-700 dark:text-amber-400">
                        <AlertCircle className="w-4 h-4 shrink-0 mt-px" />
                        <span>{t('registerRequiredForSale')}</span>
                      </div>
                    )}
                    <button
                      onClick={handleCheckoutSubmit}
                      disabled={checkoutBusy || cart.length === 0 || !canSellHere || !selectedClientId || billingClientAwaitsApproval || overstockedLines.length > 0 || overDiscountedLines.length > 0 || underCostLines.length > 0 || pinnedLines.length > 0 || catalogIsForAnotherStore || totals.failed || creditRefusal !== null || registerRequiredForSale || (takingPayment && (!selectedPaymentMethod || !validCheckoutAccount)) || (takingPayment && isCashSale && changeFor(totals.total, cashTendered) === null)}
                      className="w-full bg-zinc-950 text-white hover:bg-zinc-900 dark:bg-white dark:text-zinc-950 dark:hover:bg-zinc-100 disabled:opacity-40 font-bold py-3.5 px-4 rounded-xl text-sm flex items-center justify-center gap-2 active:scale-[0.98] transition cursor-pointer shadow-sm"
                    >
                      {checkoutBusy ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          {t('payPrintBusy')}
                        </>
                      ) : (
                        <>
                          <Receipt className="w-4 h-4" />
                          {takingPayment ? t('payPrintButton') : t('recordUnpaidButton')} ({totals.total.toFixed(2)})
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </section>
            </div>
          )}

          {activeTab === 'collect' && canCollect && activeStore?.id && (
            <CollectPendingPanel
              storeId={activeStore.id}
              isOnline={isOnline}
              paymentConfig={paymentConfig}
              methods={availablePaymentMethods}
              cashAccountId={cashAccountId}
              cashSessionId={registerMode ? cashRegister?.id ?? null : null}
              onToast={(message, type) => setToast({ message, type })}
            />
          )}

          {/* TAB 2: PRODUCTS VIEW */}
          {activeTab === 'products' && (
            <div className="flex-1 flex bg-zinc-50/20 dark:bg-white dark:bg-zinc-950/20 overflow-hidden w-full h-full p-6 text-left">
              <div className="flex-1 flex flex-col gap-6 overflow-hidden">
                {/* View Title */}
                <div className="flex items-center justify-between border-b border-zinc-200 dark:border-zinc-900 pb-4">
                  <div>
                    <h2 className="text-xl font-black text-white tracking-tight flex items-center gap-2">
                      <Package className="w-5.5 h-5.5 text-zinc-700 dark:text-zinc-400" />
                      {t('productsCatalogHeader')}
                    </h2>
                    <p className="text-xs text-zinc-500 dark:text-zinc-400 dark:text-zinc-400 mt-1">
                      {t('productsCatalogDescription')}
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    <div className="px-3.5 py-1.5 bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl text-xs font-bold text-zinc-700 dark:text-zinc-300">
                      Total: {productsList.length}
                    </div>
                  </div>
                </div>

                {/* Filters */}
                <div className="flex gap-4 items-center">
                  <div className="relative flex-1">
                    <span className="absolute inset-y-0 left-0 flex items-center pl-3.5 text-zinc-500 dark:text-zinc-400">
                      <Search className="w-4 h-4" />
                    </span>
                    <input
                      type="text"
                      value={prodSearchInput}
                      onChange={(e) => setProdSearchInput(e.target.value)}
                      className="w-full pl-10 pr-4 py-2.5 bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-xl text-zinc-800 dark:text-zinc-200 text-xs placeholder-zinc-500 focus:border-zinc-950 dark:focus:border-zinc-100 outline-none transition"
                      placeholder={t('searchProductsPlaceholder')}
                    />
                    {prodSearchInput && (
                      <button
                        onClick={() => {
                          setProdSearchInput('');
                          setProdSearchQuery('');
                        }}
                        className="absolute inset-y-0 right-0 pr-3.5 flex items-center text-zinc-500 dark:text-zinc-400 hover:text-white"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    )}
                  </div>

                  <select
                    value={prodSelectedCategory}
                    onChange={(e) => setProdSelectedCategory(e.target.value)}
                    className="bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-xl py-2.5 px-4 text-zinc-700 dark:text-zinc-300 text-xs focus:border-zinc-950 dark:focus:border-zinc-100 outline-none cursor-pointer w-48"
                  >
                    <option value="">{t('allCategoriesOption')}</option>
                    {categories.map(cat => (
                      <option key={cat.id} value={cat.id}>{cat.name}</option>
                    ))}
                  </select>
                </div>
                {(productsSearchResult?.truncated || !prodSearchQuery) && (
                  <div className="px-6 pt-2">
                    <p className="text-[10px] text-zinc-500 dark:text-zinc-400 italic">
                      {prodSearchQuery ? t('showingFirst100Products') : t('showingStockedProducts')}
                    </p>
                  </div>
                )}

                {/* Products Table */}
                <div className="flex-1 overflow-y-auto border border-zinc-200 dark:border-zinc-900 rounded-2xl bg-zinc-50/50 dark:bg-zinc-950/40 scrollbar">
                  {productsList.length === 0 ? (
                    <div className="h-full flex flex-col items-center justify-center py-20 text-center gap-3">
                      <BookOpen className="w-8 h-8 text-zinc-600" />
                      <h4 className="text-zinc-500 dark:text-zinc-400 dark:text-zinc-400 font-bold text-xs">{t('noProductsInCache')}</h4>
                      <p className="text-zinc-600 text-[11px] max-w-[280px]">{t('syncToPullCatalog')}</p>
                    </div>
                  ) : (
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="bg-white dark:bg-zinc-950 border-b border-zinc-200 dark:border-zinc-900 text-[10px] text-zinc-500 dark:text-zinc-400 font-bold uppercase tracking-wider">
                          <th className="py-3 px-4">{t('skuHeader')}</th>
                          <th className="py-3 px-4">{t('productNameHeader')}</th>
                          <th className="py-3 px-4 text-right">{t('costHeader')}</th>
                          <th className="py-3 px-4 text-right">{t('salePriceHeader')}</th>
                          <th className="py-3 px-4 text-right">{t('stockHeader')}</th>
                          <th className="py-3 px-4 text-center">{t('actionsHeader')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {productsList.map((product) => {
                          return (
                            <tr key={product.id} className="border-b border-zinc-200 dark:border-zinc-900 hover:bg-zinc-900/20 transition">                              <td className="py-3.5 px-4 font-mono font-bold text-zinc-650 dark:text-zinc-500 dark:text-zinc-400">
                                <button
                                  type="button"
                                  onClick={() => setSelectedProductDetails(product)}
                                  className="text-[10px] bg-zinc-150 dark:bg-zinc-800 text-zinc-750 dark:text-zinc-300 px-2 py-0.5 rounded mr-2 border border-zinc-200 dark:border-zinc-700/50 hover:border-zinc-500 hover:underline cursor-pointer"
                                >
                                  {product.sku}
                                </button>
                                <span className="text-[10px] text-zinc-500 dark:text-zinc-400 dark:text-zinc-400 dark:text-zinc-600">{product.barcode || 'N/A'}</span>
                              </td>
                              <td className="py-3.5 px-4 font-bold text-zinc-850 dark:text-zinc-200">{product.name}</td>
                              <td className="py-3.5 px-4 text-right text-zinc-550 dark:text-zinc-500 dark:text-zinc-400 font-mono">
                                {product.base_cost.toFixed(2)}
                              </td>
                              <td className="py-3.5 px-4 text-right font-extrabold text-zinc-900 dark:text-white font-mono">
                                {getProductGeneralDisplayPrice(product).toFixed(2)}
                              </td>
                              <td className="py-3.5 px-4 text-right font-bold text-zinc-700 dark:text-zinc-300 font-mono">
                                {product.quantity ?? 0}
                              </td>
                              <td className="py-3.5 px-4 text-center">
                                <button
                                  onClick={() => setSelectedProductDetails(product)}
                                  className="p-1.5 bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-900 dark:hover:bg-zinc-800 text-zinc-600 dark:text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white rounded-lg transition cursor-pointer"
                                  title="View Details"
                                >
                                  <Eye className="w-3.5 h-3.5" />
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>

              {/* Product dedicated detail view */}
              {selectedProductDetails && (
                <div className="fixed inset-0 z-50 bg-zinc-50 dark:bg-zinc-950 p-8 overflow-y-auto flex flex-col justify-between animate-in fade-in duration-150">
                  <div className="flex flex-col gap-5 text-left">
                    <div className="flex justify-between items-start border-b border-zinc-200 dark:border-zinc-800 pb-3">
                      <div>
                        <span className="text-[9px] font-bold text-zinc-750 dark:text-zinc-300 bg-zinc-100 dark:bg-zinc-800 px-2 py-0.5 rounded tracking-wide uppercase border border-zinc-200 dark:border-zinc-750">
                          {selectedProductDetails.sku}
                        </span>
                        <h3 className="font-bold text-zinc-800 dark:text-white text-sm mt-1.5">{selectedProductDetails.name}</h3>
                      </div>
                      <button 
                        onClick={() => setSelectedProductDetails(null)}
                        className="px-3 py-2 hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded-lg text-zinc-700 dark:text-zinc-300 transition cursor-pointer flex items-center gap-2 text-xs font-bold"
                      >
                        <ArrowLeft className="w-4 h-4" /> {t('backToList')}
                      </button>
                    </div>

                    <div className="flex flex-col gap-4 text-xs">
                      <div className="w-full max-w-xl h-72 self-center rounded-2xl overflow-hidden bg-zinc-100 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 flex items-center justify-center">
                        {getProductImageUrl(selectedProductDetails, false) ? (
                          <img
                            src={getProductImageUrl(selectedProductDetails, false)!}
                            alt={selectedProductDetails.name}
                            className="w-full h-full object-contain"
                          />
                        ) : (
                          <div className="flex flex-col items-center gap-2 text-zinc-400 dark:text-zinc-600">
                            <Package className="w-14 h-14" />
                            <span className="font-semibold">Sin imagen</span>
                          </div>
                        )}
                      </div>
                      {selectedProductDetails.description && (
                        <div className="flex flex-col gap-1">
                          <span className="text-[10px] font-bold text-zinc-500 dark:text-zinc-400 uppercase">Description</span>
                          <p className="text-zinc-750 dark:text-zinc-300 bg-zinc-50 dark:bg-white dark:bg-zinc-950 p-3 rounded-xl border border-zinc-200 dark:border-zinc-900 leading-relaxed">
                            {selectedProductDetails.description}
                          </p>
                        </div>
                      )}

                      <div className="grid grid-cols-2 gap-3 bg-zinc-50 dark:bg-zinc-50/50 dark:bg-zinc-950/40 p-3 rounded-xl border border-zinc-200 dark:border-zinc-800/60">
                        <div className="flex flex-col gap-0.5">
                          <span className="text-[9px] font-bold text-zinc-500 dark:text-zinc-400 uppercase">Barcode</span>
                          <span className="font-mono text-zinc-750 dark:text-zinc-300 font-bold">{selectedProductDetails.barcode || 'N/A'}</span>
                        </div>
                        <div className="flex flex-col gap-0.5">
                          <span className="text-[9px] font-bold text-zinc-500 dark:text-zinc-400 uppercase">{t('serviceItem')}</span>
                          <span className="text-zinc-750 dark:text-zinc-300 font-semibold">{selectedProductDetails.is_service === 1 ? 'Yes' : 'No'}</span>
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-3 bg-zinc-50 dark:bg-zinc-50/50 dark:bg-zinc-950/40 p-3 rounded-xl border border-zinc-200 dark:border-zinc-800/60">
                        <div className="flex flex-col gap-0.5">
                          <span className="text-[9px] font-bold text-zinc-500 dark:text-zinc-400 uppercase">{t('baseCost')}</span>
                          <span className="font-mono text-zinc-750 dark:text-zinc-300 font-bold">{selectedProductDetails.base_cost.toFixed(2)}</span>
                        </div>
                        <div className="flex flex-col gap-0.5">
                          <span className="text-[9px] font-bold text-zinc-500 dark:text-zinc-400 uppercase">{t('basePrice')}</span>
                          <span className="font-mono text-zinc-900 dark:text-white font-black">{getProductGeneralDisplayPrice(selectedProductDetails).toFixed(2)}</span>
                        </div>
                      </div>

                      <div className="flex flex-col gap-1.5">
                        <span className="text-[10px] font-bold text-zinc-500 dark:text-zinc-400 uppercase">Inventory & Category</span>
                        <div className="flex flex-col gap-1 bg-zinc-50 dark:bg-zinc-50/50 dark:bg-zinc-950/40 p-3 rounded-xl border border-zinc-200 dark:border-zinc-800/60 font-semibold">
                          <div className="flex justify-between text-zinc-600 dark:text-zinc-500 dark:text-zinc-400">
                            <span>Category:</span>
                            <span className="text-zinc-800 dark:text-zinc-200">{getCategoryName(selectedProductDetails.category_id)}</span>
                          </div>
                          <div className="flex justify-between text-zinc-600 dark:text-zinc-500 dark:text-zinc-400 mt-1">
                            <span>Available Stock:</span>
                            <span className="text-zinc-900 dark:text-zinc-150 font-bold font-mono">{selectedProductDetails.quantity ?? 0} units</span>
                          </div>
                        </div>
                      </div>

                      {/* PRECIOS POR LISTA */}
                      <div className="flex flex-col gap-1.5 mt-1">
                        <span className="text-[10px] font-bold text-zinc-500 dark:text-zinc-400 uppercase">{t('priceListPricesLabel')}</span>
                        <div className="flex flex-col gap-2 bg-zinc-50 dark:bg-zinc-50/50 dark:bg-zinc-950/40 p-3 rounded-xl border border-zinc-200 dark:border-zinc-800/60 text-[11px]">
                          {getProductPriceListPrices(selectedProductDetails).map(lp => (
                            <div key={lp.id} className="flex justify-between items-center text-zinc-500 dark:text-zinc-400">
                              <span className="font-semibold text-zinc-750 dark:text-zinc-300">{lp.name}:</span>
                              <div className="flex flex-col items-end">
                                <span className="font-bold text-zinc-900 dark:text-white font-mono">{lp.price.toFixed(2)}</span>
                                <span className="text-[9px] text-zinc-500 dark:text-zinc-400 font-mono">({lp.basePrice.toFixed(2)})</span>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>

                  <button
                    onClick={() => {
                      addToCart(selectedProductDetails);
                      setToast({ message: `Added ${selectedProductDetails.name} to cart.`, type: 'success' });
                    }}                    className="w-full bg-zinc-950 hover:bg-zinc-900 text-white dark:bg-white dark:text-zinc-950 dark:hover:bg-zinc-100 font-bold py-2.5 rounded-xl text-xs flex items-center justify-center gap-1 cursor-pointer active:scale-95 transition shadow-sm"
                  >
                    <Plus className="w-4 h-4" /> Add to Order
                  </button>
                </div>
              )}
            </div>
          )}

          {/* TAB 3: CLIENTS VIEW */}
          {activeTab === 'clients' && (
            <div className="flex-1 bg-zinc-100/10 dark:bg-zinc-950/20 overflow-hidden w-full h-full p-6 text-left flex flex-col gap-6">
              <div className="flex items-center justify-between border-b border-zinc-200 dark:border-zinc-900 pb-4">
                <div>
                  <h2 className="text-xl font-black text-zinc-800 dark:text-white tracking-tight flex items-center gap-2 font-sans">
                    <Users className="w-5.5 h-5.5 text-zinc-700 dark:text-zinc-300" />
                    {t('clientsDirectoryHeader')}
                  </h2>
                  <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">{t('clientsDirectoryDescription')}</p>
                </div>
                <button
                  onClick={() => setShowNewClientModal(true)}
                  className="px-4 py-2 bg-white dark:bg-zinc-950 hover:bg-zinc-900 dark:bg-white dark:text-zinc-950 dark:hover:bg-zinc-100 text-white text-xs font-bold rounded-xl flex items-center gap-1.5 cursor-pointer transition active:scale-95 shadow-sm"
                >
                  <UserPlus className="w-4 h-4" /> {t('registerNewCustomerButton')}
                </button>
              </div>

              {/* Search */}
              <div className="relative">
                <span className="absolute inset-y-0 left-0 flex items-center pl-3.5 text-zinc-500 dark:text-zinc-400">
                  <Search className="w-4 h-4" />
                </span>
                <input
                  type="text"
                  value={clientSearchInput}
                  onChange={(e) => setClientSearchInput(e.target.value)}
                  className="w-full pl-10 pr-4 py-2.5 bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-xl text-zinc-850 dark:text-zinc-200 text-xs placeholder-zinc-450 dark:placeholder-zinc-500 focus:border-zinc-950 dark:focus:border-zinc-100 outline-none transition"
                  placeholder={t('searchClientsPlaceholder')}
                />
                {clientSearchInput && (
                  <button
                    onClick={() => {
                      setClientSearchInput('');
                      setClientSearchQuery('');
                    }}
                    className="absolute inset-y-0 right-0 pr-3.5 flex items-center text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-white"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>

              {/* Table */}
              <div className="flex-1 overflow-y-auto border border-zinc-200 dark:border-zinc-900 rounded-2xl bg-white dark:bg-zinc-50/50 dark:bg-zinc-950/40 scrollbar shadow-sm dark:shadow-none">
                {dbCounts.clientsCount === 0 ? (
                  <div className="h-full flex flex-col items-center justify-center py-20 text-center gap-3">
                    <Users className="w-8 h-8 text-zinc-450 dark:text-zinc-650" />
                    <h4 className="text-zinc-700 dark:text-zinc-500 dark:text-zinc-400 font-bold text-xs">{t('noClientsCached')}</h4>
                    <p className="text-zinc-500 dark:text-zinc-400 text-[11px] max-w-[280px]">{t('syncToPullClients')}</p>
                  </div>
                ) : clientsList.length === 0 ? (
                  <div className="h-full flex flex-col items-center justify-center py-20 text-center gap-2">
                    <Search className="w-8 h-8 text-zinc-455 dark:text-zinc-655" />
                    <h4 className="text-zinc-700 dark:text-zinc-500 dark:text-zinc-400 font-bold text-xs">{t('noMatchingClients')}</h4>
                    <p className="text-zinc-500 dark:text-zinc-400 text-[11px]">{t('adjustClientSearch')}</p>
                  </div>
                ) : (
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-zinc-50/50 dark:bg-zinc-950 border-b border-zinc-250 dark:border-zinc-200 dark:border-zinc-900 text-[10px] text-zinc-550 dark:text-zinc-500 font-bold uppercase tracking-wider">
                        <th className="py-3 px-4">{t('clientIdTaxCodeHeader')}</th>
                        <th className="py-3 px-4">{t('fullNameHeader')}</th>
                        <th className="py-3 px-4">{t('phoneHeader')}</th>
                        <th className="py-3 px-4">{t('emailHeader')}</th>
                        <th className="py-3 px-4 text-center">{t('actionsHeader')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {clientsList.map((client) => (
                        <tr key={client.id} className="border-b border-zinc-150 dark:border-zinc-850 hover:bg-zinc-50 dark:hover:bg-zinc-900/20 transition">
                          <td className="py-3.5 px-4 font-mono font-bold text-zinc-650 dark:text-zinc-500 dark:text-zinc-400">
                            <span className="text-[10px] bg-zinc-150 dark:bg-zinc-850 text-zinc-750 dark:text-zinc-300 px-2 py-0.5 rounded mr-2 border border-zinc-200 dark:border-zinc-850/50">
                              {client.identification_number || 'Walk-In'}
                            </span>
                          </td>
                          <td className="py-3.5 px-4 font-bold text-zinc-850 dark:text-zinc-200">
                            <button type="button" onClick={() => setSelectedClientDetails(client)} className="hover:underline hover:text-zinc-950 dark:hover:text-white cursor-pointer text-left">
                              {client.name}
                            </button>
                          </td>
                          <td className="py-3.5 px-4 text-zinc-700 dark:text-zinc-300 font-mono">{client.phone || '—'}</td>
                          <td className="py-3.5 px-4 text-zinc-500 dark:text-zinc-400 dark:text-zinc-450">{client.email || '—'}</td>
                          <td className="py-3.5 px-4 text-center">
                            <div className="flex items-center justify-center gap-1.5">
                              <button
                                onClick={() => setSelectedClientDetails(client)}
                                className="p-1.5 bg-zinc-50 dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-550 dark:text-zinc-500 dark:text-zinc-400 hover:text-zinc-850 dark:hover:text-white border border-zinc-200 dark:border-zinc-800 rounded-lg transition cursor-pointer"
                                title="Show Details"
                              >
                                <Eye className="w-3.5 h-3.5" />
                              </button>
                              <button
                                onClick={() => {
                                  setEditingClient(client);
                                  setEditClientName(client.name);
                                  setEditClientPhone(client.phone || '');
                                  setEditClientEmail(client.email || '');
                                  setEditClientIdent(client.identification_number || '');
                                }}
                                className="p-1.5 bg-zinc-50 dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-750 dark:text-zinc-300 border border-zinc-200 dark:border-zinc-800 rounded-lg transition cursor-pointer"
                                title="Edit Client"
                              >
                                <Edit className="w-3.5 h-3.5" />
                              </button>
                              <button
                                onClick={() => {
                                  setSelectedClientId(client.id);
                                  setActiveTab('checkout');
                                  setToast({ message: t('toastAssignedBilling', { name: client.name }), type: 'success' });
                                }}
                                className="px-2.5 py-1 bg-zinc-950 hover:bg-zinc-900 text-white dark:bg-white dark:text-zinc-950 dark:hover:bg-zinc-100 font-bold rounded-lg transition cursor-pointer text-[10px] flex items-center gap-1 shadow-sm"
                              >
                                <Check className="w-3 h-3" /> {t('selectBillingButton')}
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
              {clientsList.length >= 100 && (
                <div className="px-6 pt-2">
                  <p className="text-[10px] text-zinc-500 dark:text-zinc-400 italic">
                    {t('showingFirst100Clients')}
                  </p>
                </div>
              )}
            </div>
          )}

          {/* TAB 4: COMPLETED INVOICES VIEW */}
          {activeTab === 'invoices' && (
            <div className="flex-1 bg-zinc-100/10 dark:bg-zinc-950/20 overflow-hidden w-full h-full p-6 text-left flex flex-col gap-6 font-sans">
              <div className="flex items-center justify-between border-b border-zinc-200 dark:border-zinc-900 pb-4">
                <div>
                  <h2 className="text-xl font-black text-zinc-800 dark:text-white tracking-tight flex items-center gap-2">
                    <Receipt className="w-5.5 h-5.5 text-zinc-700 dark:text-zinc-300" />
                    {t('completedInvoicesHeader')}
                  </h2>
                  <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">{t('completedInvoicesDescription')}</p>
                </div>
                <div className="relative w-72">
                  <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400 pointer-events-none" />
                  <input
                    type="search"
                    value={invoiceSearchQuery}
                    onChange={(e) => setInvoiceSearchQuery(e.target.value)}
                    placeholder={t('searchInvoices')}
                    aria-label={t('searchInvoices')}
                    className="w-full bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl pl-9 pr-3 py-2 text-xs text-zinc-800 dark:text-zinc-200 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 dark:focus:border-zinc-600"
                  />
                </div>
              </div>
              {completedInvoices.length >= 100 && (
                <p className="text-[10px] text-zinc-500 dark:text-zinc-400 italic -mt-4">
                  {t('showing100RecentTransactions')}
                </p>
              )}

              {/* Invoices list */}
              <div className="flex-1 overflow-y-auto border border-zinc-200 dark:border-zinc-900 rounded-2xl bg-white dark:bg-zinc-950/40 scrollbar shadow-sm dark:shadow-none">
                {completedInvoices.length === 0 ? (
                  <div className="h-full flex flex-col items-center justify-center py-20 text-center gap-3">
                    <Receipt className="w-8 h-8 text-zinc-450 dark:text-zinc-650" />
                    <h4 className="text-zinc-700 dark:text-zinc-500 dark:text-zinc-400 font-bold text-xs">{t('noCompletedSales')}</h4>
                    <p className="text-zinc-500 dark:text-zinc-400 text-[11px] max-w-[280px]">{t('runTransactionsToPopulate')}</p>
                  </div>
                ) : (
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-zinc-50/50 dark:bg-zinc-950 border-b border-zinc-250 dark:border-zinc-200 dark:border-zinc-900 text-[10px] text-zinc-550 dark:text-zinc-500 font-bold uppercase tracking-wider">
                        <th className="py-3 px-4">{t('invoiceReferenceHeader')}</th>
                        <th className="py-3 px-4">{t('customerNameHeader')}</th>
                        <th className="py-3 px-4 text-center">{t('paymentChannelHeader')}</th>
                        <th className="py-3 px-4 text-right">{t('taxAmountHeader')}</th>
                        <th className="py-3 px-4 text-right">{t('totalSaleHeader')}</th>
                        <th className="py-3 px-4 text-center">{t('syncStatusHeader')}</th>
                        <th className="py-3 px-4">{t('checkoutDateHeader')}</th>
                        <th className="py-3 px-4 text-center">{t('actionsHeader')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {completedInvoices.map((inv) => (
                        <tr key={inv.id} className="border-b border-zinc-150 dark:border-zinc-850 hover:bg-zinc-50 dark:hover:bg-zinc-900/20 transition">
                          <td className="py-3.5 px-4 font-mono font-bold text-zinc-750 dark:text-zinc-300 truncate max-w-[140px]" title={inv.id}>
                            <button type="button" onClick={() => setSelectedInvoiceDetails(inv)} className="hover:underline hover:text-zinc-950 dark:hover:text-white cursor-pointer text-left max-w-full truncate">
                              {(inv as any).invoice_number || inv.id}
                            </button>
                          </td>
                          <td className="py-3.5 px-4 font-bold text-zinc-850 dark:text-zinc-200">
                            {documentName(inv)}
                          </td>
                          <td className="py-3.5 px-4 text-center font-bold">
                            <span className="text-[10px] uppercase font-bold text-zinc-750 dark:text-zinc-300 bg-zinc-100 dark:bg-zinc-800 px-2 py-0.5 rounded border border-zinc-205 dark:border-zinc-750">
                              {paymentConfig.methods.find(method => method.value === canonicalPaymentMethod(inv.payment_method || ''))?.label || inv.payment_method || (inv as any).payment_type || '—'}
                            </span>
                          </td>
                          <td className="py-3.5 px-4 text-right font-mono text-zinc-500 dark:text-zinc-400 dark:text-zinc-450">
                            {inv.tax_amount.toFixed(2)}
                          </td>
                          <td className="py-3.5 px-4 text-right font-extrabold text-zinc-900 dark:text-white font-mono">
                            {inv.total.toFixed(2)}
                          </td>
                          <td className="py-3.5 px-4 text-center font-bold">
                            {(() => {
                              const status = documentStatus(inv);
                              if (status === 'synced') return (
                                <span className="inline-flex items-center gap-1 text-[9px] uppercase font-bold text-emerald-600 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-500/10 px-2 py-0.5 rounded border border-emerald-200 dark:border-emerald-500/10">
                                  <ShieldCheck className="w-3 h-3" /> {t('statusSynced')}
                                </span>
                              );
                              if (status === 'blocked') return (
                                <span className="inline-flex items-center gap-1 text-[9px] uppercase font-bold text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-500/10 px-2 py-0.5 rounded border border-red-200 dark:border-red-500/10" title={inv.sync_error || ''}>
                                  <AlertCircle className="w-3 h-3" /> {t('syncStatusBlocked')}
                                </span>
                              );
                              if (status === 'failed') return (
                                <span className="inline-flex items-center gap-1 text-[9px] uppercase font-bold text-amber-600 dark:text-amber-400 bg-amber-50 dark:bg-amber-500/10 px-2 py-0.5 rounded border border-amber-200 dark:border-amber-500/10" title={inv.sync_error || ''}>
                                  <AlertCircle className="w-3 h-3" /> {t('statusFailed')}
                                </span>
                              );
                              return (
                                <span className="inline-flex items-center gap-1 text-[9px] uppercase font-bold text-orange-600 dark:text-orange-400 bg-orange-50 dark:bg-orange-500/10 px-2 py-0.5 rounded border border-orange-200 dark:border-orange-500/10">
                                  <RefreshCw className={`w-3 h-3 text-orange-500 dark:text-orange-400 ${status === 'syncing' ? 'animate-spin' : ''}`} />
                                  {status === 'syncing' ? t('statusSyncing') : t('statusPending')}
                                </span>
                              );
                            })()}
                          </td>
                          <td className="py-3.5 px-4 text-zinc-500 dark:text-zinc-400 dark:text-zinc-450 font-medium">
                            {new Date(inv.created_at).toLocaleString()}
                          </td>
                          <td className="py-3.5 px-4 text-center">
                            <div className="flex items-center justify-center gap-1.5">
                              <button
                                onClick={() => setSelectedInvoiceDetails(inv)}
                                className="p-1.5 bg-zinc-50 dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-550 dark:text-zinc-500 dark:text-zinc-400 hover:text-zinc-850 dark:hover:text-white border border-zinc-200 dark:border-zinc-800 rounded-lg transition cursor-pointer"
                                aria-label={t('viewDetailsLabel')} title={t('viewDetailsLabel')}
                              >
                                <Eye className="w-3.5 h-3.5" />
                              </button>
                              <button
                                onClick={() => reprintInvoice(inv)}
                                className="p-1.5 bg-zinc-50 dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-550 dark:text-zinc-500 dark:text-zinc-400 hover:text-zinc-850 dark:hover:text-white border border-zinc-200 dark:border-zinc-800 rounded-lg transition cursor-pointer"
                                aria-label={t('reprintReceipt')} title={t('reprintReceipt')}
                              >
                                <Receipt className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}

          {/* TAB: DOCUMENT SYNC */}
          {activeTab === 'sync' && (
            <div className="flex-1 bg-zinc-100/10 dark:bg-zinc-950/20 overflow-hidden w-full h-full p-6 text-left flex flex-col gap-6 font-sans">
              <div className="flex items-center justify-between border-b border-zinc-200 dark:border-zinc-900 pb-4">
                <div>
                  <h2 className="text-xl font-black text-zinc-800 dark:text-white tracking-tight flex items-center gap-2">
                    <CloudCog className="w-5.5 h-5.5 text-zinc-700 dark:text-zinc-300" />
                    {t('syncDocumentsTitle')}
                  </h2>
                  <p className="text-sm font-bold mt-1.5">
                    {queueSummary.unsent === 0 ? (
                      <span className="text-emerald-600 dark:text-emerald-400">{t('everythingSent')}</span>
                    ) : (
                      <span className="text-amber-600 dark:text-amber-400">
                        {t(queueSummary.unsent === 1 ? 'unsentSales' : 'unsentSalesPlural', { count: queueSummary.unsent })}
                        {queueSummary.blocked > 0 && (
                          <span className="text-red-600 dark:text-red-400">
                            {' · '}
                            {t(queueSummary.blocked === 1 ? 'stuckSales' : 'stuckSalesPlural', { count: queueSummary.blocked })}
                          </span>
                        )}
                      </span>
                    )}
                  </p>
                </div>
                <button
                  onClick={handleSyncNow}
                  disabled={hookSyncing || !isOnline}
                  className="px-4 py-2 bg-zinc-950 text-white hover:bg-zinc-900 dark:bg-white dark:text-zinc-950 dark:hover:bg-zinc-100 disabled:opacity-40 rounded-xl text-xs font-bold flex items-center gap-2 transition cursor-pointer"
                >
                  <RefreshCw className={`w-4 h-4 ${hookSyncing ? 'animate-spin' : ''}`} />
                  {t('retrySyncButton')}
                </button>
              </div>

              <div className="grid grid-cols-5 gap-3">
                {([
                  ['pending', t('statusPending'), 'text-orange-600 dark:text-orange-400'],
                  ['syncing', t('statusSyncing'), 'text-blue-600 dark:text-blue-400'],
                  ['failed', t('statusFailed'), 'text-amber-600 dark:text-amber-400'],
                  ['blocked', t('syncStatusBlocked'), 'text-red-600 dark:text-red-400'],
                  ['synced', t('statusSynced'), 'text-emerald-600 dark:text-emerald-400'],
                ] as const).map(([status, label, color]) => (
                  <div key={status} className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/40 p-3">
                    <p className="text-[10px] uppercase font-bold text-zinc-500 dark:text-zinc-400">{label}</p>
                    <p className={`text-2xl font-black mt-1 ${color}`}>
                      {[...syncDocuments, ...syncQuotes].filter(document => documentStatus(document) === status).length}
                    </p>
                  </div>
                ))}
              </div>

              <div className="flex-1 overflow-y-auto border border-zinc-200 dark:border-zinc-900 rounded-2xl bg-white dark:bg-zinc-950/40 scrollbar shadow-sm dark:shadow-none">
                {syncDocuments.length === 0 && syncQuotes.length === 0 ? (
                  <div className="h-full flex flex-col items-center justify-center gap-3 text-center">
                    <CloudCog className="w-9 h-9 text-zinc-400" />
                    <p className="text-xs font-bold text-zinc-700 dark:text-zinc-300">{t('noSyncDocuments')}</p>
                  </div>
                ) : (
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-zinc-50 dark:bg-zinc-950 border-b border-zinc-200 dark:border-zinc-900 text-[10px] text-zinc-500 font-bold uppercase tracking-wider">
                        <th className="py-3 px-4">{t('documentLabel')}</th>
                        <th className="py-3 px-4">{t('checkoutDateHeader')}</th>
                        <th className="py-3 px-4 text-right">{t('totalSaleHeader')}</th>
                        <th className="py-3 px-4 text-center">{t('syncStatusHeader')}</th>
                        <th className="py-3 px-4">{t('lastAttemptLabel')}</th>
                        <th className="py-3 px-4 text-center">{t('actionsHeader')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {syncDocuments.map(invoice => {
                        const status = documentStatus(invoice);
                        const statusStyles = status === 'synced'
                          ? 'text-emerald-600 bg-emerald-50 border-emerald-200 dark:text-emerald-400 dark:bg-emerald-500/10 dark:border-emerald-500/20'
                          : status === 'failed'
                            ? 'text-red-600 bg-red-50 border-red-200 dark:text-red-400 dark:bg-red-500/10 dark:border-red-500/20'
                            : status === 'syncing'
                              ? 'text-blue-600 bg-blue-50 border-blue-200 dark:text-blue-400 dark:bg-blue-500/10 dark:border-blue-500/20'
                              : 'text-orange-600 bg-orange-50 border-orange-200 dark:text-orange-400 dark:bg-orange-500/10 dark:border-orange-500/20';
                        return (
                          <tr key={invoice.id} className="border-b border-zinc-100 dark:border-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-900/30">
                            <td className="py-3 px-4 font-mono font-bold text-zinc-800 dark:text-zinc-200 max-w-[220px] truncate">
                              <button type="button" onClick={() => setSelectedInvoiceDetails(invoice)} className="hover:underline hover:text-zinc-950 dark:hover:text-white cursor-pointer text-left max-w-full truncate">
                                {invoice.invoice_number || invoice.id}
                              </button>
                            </td>
                            <td className="py-3 px-4 text-zinc-500 dark:text-zinc-400">{new Date(invoice.created_at).toLocaleString()}</td>
                            <td className="py-3 px-4 text-right font-bold text-zinc-800 dark:text-zinc-200">{invoice.total.toFixed(2)}</td>
                            <td className="py-3 px-4 text-center">
                              <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[9px] uppercase font-bold ${statusStyles}`}>
                                {status === 'failed' && <AlertCircle className="w-3 h-3" />}
                                {status === 'syncing' && <RefreshCw className="w-3 h-3 animate-spin" />}
                                {status === 'pending' && <Clock3 className="w-3 h-3" />}
                                {status === 'synced' && <ShieldCheck className="w-3 h-3" />}
                                {t(`status${status.charAt(0).toUpperCase()}${status.slice(1)}`)}
                              </span>
                            </td>
                            <td className="py-3 px-4 text-zinc-500 dark:text-zinc-400">{invoice.last_sync_attempt_at ? new Date(invoice.last_sync_attempt_at).toLocaleString() : t('neverLabel')}</td>
                            <td className="py-3 px-4 text-center whitespace-nowrap">
                              <button onClick={() => setSelectedInvoiceDetails(invoice)} className="p-1.5 rounded-lg border border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800" aria-label={t('viewDetailsTitle')} title={t('viewDetailsTitle')}>
                                <Eye className="w-3.5 h-3.5" />
                              </button>
                              {canModifyInvoice(invoice) && (
                                <>
                                  <button onClick={() => handleEditInvoice(invoice)} className="p-1.5 ml-1 rounded-lg border border-blue-200 dark:border-blue-900 text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/30" aria-label={t('editInvoiceButton')} title={t('editInvoiceButton')}>
                                    <Edit className="w-3.5 h-3.5" />
                                  </button>
                                  <button onClick={() => setInvoicePendingDelete(invoice)} className="p-1.5 ml-1 rounded-lg border border-red-200 dark:border-red-900 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30" aria-label={t('deleteInvoiceButton')} title={t('deleteInvoiceButton')}>
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                      {syncQuotes.map(quote => {
                        const status = documentStatus(quote);
                        const statusStyles = status === 'synced'
                          ? 'text-emerald-600 bg-emerald-50 border-emerald-200 dark:text-emerald-400 dark:bg-emerald-500/10 dark:border-emerald-500/20'
                          : status === 'failed'
                            ? 'text-red-600 bg-red-50 border-red-200 dark:text-red-400 dark:bg-red-500/10 dark:border-red-500/20'
                            : status === 'syncing'
                              ? 'text-blue-600 bg-blue-50 border-blue-200 dark:text-blue-400 dark:bg-blue-500/10 dark:border-blue-500/20'
                              : 'text-orange-600 bg-orange-50 border-orange-200 dark:text-orange-400 dark:bg-orange-500/10 dark:border-orange-500/20';
                        return (
                          <tr key={`quote-${quote.id}`} className="border-b border-zinc-100 dark:border-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-900/30">
                            <td className="py-3 px-4 font-mono font-bold text-zinc-800 dark:text-zinc-200 max-w-[220px] truncate">
                              <button type="button" onClick={() => setSelectedQuoteDetails(quote)} className="hover:underline cursor-pointer text-left max-w-full truncate flex items-center gap-1.5">
                                <FileText className="w-3.5 h-3.5 shrink-0" /> {quote.quote_number || quote.id}
                              </button>
                            </td>
                            <td className="py-3 px-4 text-zinc-500 dark:text-zinc-400">{new Date(quote.created_at).toLocaleString()}</td>
                            <td className="py-3 px-4 text-right font-bold text-zinc-800 dark:text-zinc-200">{quote.total.toFixed(2)}</td>
                            <td className="py-3 px-4 text-center">
                              <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[9px] uppercase font-bold ${statusStyles}`}>
                                {status === 'failed' && <AlertCircle className="w-3 h-3" />}
                                {status === 'syncing' && <RefreshCw className="w-3 h-3 animate-spin" />}
                                {status === 'pending' && <Clock3 className="w-3 h-3" />}
                                {status === 'synced' && <ShieldCheck className="w-3 h-3" />}
                                {t(`status${status.charAt(0).toUpperCase()}${status.slice(1)}`)}
                              </span>
                            </td>
                            <td className="py-3 px-4 text-zinc-500 dark:text-zinc-400">{quote.last_sync_attempt_at ? new Date(quote.last_sync_attempt_at).toLocaleString() : t('neverLabel')}</td>
                            <td className="py-3 px-4 text-center">
                              <button onClick={() => setSelectedQuoteDetails(quote)} className="p-1.5 rounded-lg border border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800">
                                <Eye className="w-3.5 h-3.5" />
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}

          {/* TAB 5: QUOTES VIEW */}
          {activeTab === 'quotes' && (
            <div className="flex-1 bg-zinc-100/10 dark:bg-zinc-950/20 overflow-hidden w-full h-full p-6 text-left flex flex-col gap-6 font-sans">
              <div className="flex items-center justify-between border-b border-zinc-200 dark:border-zinc-900 pb-4">
                <div>
                  <h2 className="text-xl font-black text-zinc-850 dark:text-white tracking-tight flex items-center gap-2">
                    <FileText className="w-5.5 h-5.5 text-zinc-750 dark:text-zinc-300" />
                    {t('quotesCache')}
                  </h2>
                  <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">Review customer quotes compiled offline on this terminal.</p>
                </div>
              </div>

              {/* Quotes table list */}
              <div className="flex-1 overflow-y-auto border border-zinc-200 dark:border-zinc-900 rounded-2xl bg-white dark:bg-zinc-50/50 dark:bg-zinc-950/40 scrollbar shadow-sm dark:shadow-none">
                {quotesList.length === 0 ? (
                  <div className="h-full flex flex-col items-center justify-center py-20 text-center gap-3">
                    <FileText className="w-8 h-8 text-zinc-450 dark:text-zinc-650 animate-pulse" />
                    <h4 className="text-zinc-700 dark:text-zinc-500 dark:text-zinc-400 font-bold text-xs">{t('noLocalQuotes')}</h4>
                    <p className="text-zinc-500 dark:text-zinc-400 text-[11px] max-w-[280px]">Compile quotes offline or pull quote context from the backend using the main sync loop.</p>
                  </div>
                ) : (
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-zinc-50/50 dark:bg-zinc-950 border-b border-zinc-250 dark:border-zinc-200 dark:border-zinc-900 text-[10px] text-zinc-550 dark:text-zinc-500 font-bold uppercase tracking-wider">
                        <th className="py-3 px-4">{t('invoiceReferenceHeader') || 'Referencia'}</th>
                        <th className="py-3 px-4">{t('customerNameHeader') || 'Cliente'}</th>
                        <th className="py-3 px-4">{t('checkoutDateHeader') || 'Fecha'}</th>
                        <th className="py-3 px-4">{t('validUntilLabel') || 'Vence el'}</th>
                        <th className="py-3 px-4 text-right">{t('totalSaleHeader') || 'Total'}</th>
                        <th className="py-3 px-4 text-center">Estado</th>
                        <th className="py-3 px-4 text-center">{t('syncStatusHeader')}</th>
                        <th className="py-3 px-4 text-center">{t('actionsHeader')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {quotesList.map((quote) => {
                        const isExpired = new Date() > new Date(quote.valid_until);
                        return (
                          <tr key={quote.id} className="border-b border-zinc-150 dark:border-zinc-850 hover:bg-zinc-50 dark:hover:bg-zinc-900/20 transition">
                            <td className="py-3.5 px-4 font-mono font-bold text-zinc-750 dark:text-zinc-300 truncate max-w-[140px]" title={quote.id}>
                              <button type="button" onClick={() => setSelectedQuoteDetails(quote)} className="hover:underline hover:text-zinc-950 dark:hover:text-white cursor-pointer text-left max-w-full truncate">
                                {quote.quote_number || quote.id}
                              </button>
                            </td>
                            <td className="py-3.5 px-4 font-bold text-zinc-850 dark:text-zinc-200">
                              {getClientName(quote.client_id)}
                            </td>
                            <td className="py-3.5 px-4 text-zinc-550 dark:text-zinc-450 font-medium">
                              {new Date(quote.created_at).toLocaleString()}
                            </td>
                            <td className="py-3.5 px-4 text-zinc-550 dark:text-zinc-450 font-medium">
                              {new Date(quote.valid_until).toLocaleDateString()}
                            </td>
                            <td className="py-3.5 px-4 text-right font-extrabold text-zinc-900 dark:text-white font-mono">
                              {quote.total.toFixed(2)}
                            </td>
                            <td className="py-3.5 px-4 text-center font-bold">
                              {isExpired ? (
                                <span className="inline-flex items-center gap-1 text-[9px] uppercase font-bold text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/20 px-2 py-0.5 rounded border border-red-200 dark:border-red-900/30">
                                  Vencida
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 text-[9px] uppercase font-bold text-emerald-600 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-500/10 px-2 py-0.5 rounded border border-emerald-250 dark:border-emerald-900/30">
                                  Vigente
                                </span>
                              )}
                            </td>
                            <td className="py-3.5 px-4 text-center font-bold">
                              {documentStatus(quote) === 'synced' && (
                                <span className="text-[9px] uppercase font-bold text-emerald-600 dark:text-emerald-400">{t('statusSynced')}</span>
                              )}
                              {documentStatus(quote) === 'pending' && (
                                <span className="text-[9px] uppercase font-bold text-orange-600 dark:text-orange-400">{t('statusPending')}</span>
                              )}
                              {quote.sync_status === 'syncing' && <span className="text-[9px] uppercase font-bold text-blue-600 dark:text-blue-400">{t('statusSyncing')}</span>}
                              {quote.sync_status === 'failed' && <span className="text-[9px] uppercase font-bold text-red-600 dark:text-red-400" title={quote.sync_error || ''}>{t('statusFailed')}</span>}
                            </td>
                            <td className="py-3.5 px-4 text-center">
                              <div className="flex items-center justify-center gap-1.5">
                                <button
                                  onClick={() => setSelectedQuoteDetails(quote)}
                                  className="p-1.5 bg-zinc-50 dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-555 dark:text-zinc-500 dark:text-zinc-400 hover:text-zinc-850 dark:hover:text-white border border-zinc-200 dark:border-zinc-800 rounded-lg transition cursor-pointer"
                                  title="Show Details"
                                >
                                  <Eye className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  onClick={() => {
                                    setEditingQuote(quote);
                                    setEditQuoteNotes(quote.notes || '');
                                    const days = Math.round((new Date(quote.valid_until).getTime() - new Date(quote.created_at).getTime()) / (1000 * 60 * 60 * 24));
                                    setEditQuoteValidityDays(days > 0 ? days : 15);
                                  }}
                                  className="p-1.5 bg-zinc-50 dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-750 dark:text-zinc-300 border border-zinc-200 dark:border-zinc-800 rounded-lg transition cursor-pointer"
                                  title="Edit Notes & Validity"
                                >
                                  <Edit className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  onClick={() => handleConvertQuoteToOrder(quote)}
                                  className="px-2.5 py-1 bg-zinc-950 hover:bg-zinc-900 text-white dark:bg-white dark:text-zinc-950 dark:hover:bg-zinc-100 font-bold rounded-lg transition cursor-pointer text-[10px] flex items-center gap-1 shadow-sm"
                                >
                                  <ShoppingCart className="w-3 h-3" /> {t('convertQuoteToOrder')}
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}

        </div>
      </div>

      {/* MODAL 1: Create Client Modal */}
      {showNewClientModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-6 bg-black/60 backdrop-blur-sm">
          <div className="w-full max-w-md glass-panel rounded-3xl p-6 shadow-2xl border border-zinc-200 dark:border-zinc-800 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex justify-between items-center pb-4 border-b border-zinc-200 dark:border-zinc-900">
              <h2 className="text-base font-bold text-white flex items-center gap-2">
                <UserPlus className="w-5 h-5 text-zinc-700 dark:text-zinc-400" />
                {t('registerNewClientHeader')}
              </h2>
              <button 
                onClick={() => setShowNewClientModal(false)}
                className="p-1.5 hover:bg-zinc-900 rounded-lg text-zinc-500 dark:text-zinc-400 dark:text-zinc-400 hover:text-white transition cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreateClientSubmit} className="flex flex-col gap-4 mt-4 text-left">
              <div className="flex flex-col gap-1">
                <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400 dark:text-zinc-400">{t('fullNameHeader')} *</label>
                <input
                  type="text"
                  required
                  value={clientName}
                  onChange={(e) => setClientName(e.target.value)}
                  className="w-full bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-xl py-2.5 px-3 text-zinc-800 dark:text-zinc-200 text-xs focus:border-zinc-950 dark:focus:border-zinc-100 outline-none"
                  placeholder="e.g. John Doe"
                />
              </div>

              <div className="flex flex-col gap-1">
                <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400 dark:text-zinc-400">{t('taxIdLabel')}</label>
                <input
                  type="text"
                  value={clientIdent}
                  onChange={(e) => setClientIdent(e.target.value)}
                  className="w-full bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-xl py-2.5 px-3 text-zinc-800 dark:text-zinc-200 text-xs focus:border-zinc-950 dark:focus:border-zinc-100 outline-none"
                  placeholder="e.g. RTN-10293029"
                />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div className="flex flex-col gap-1">
                  <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400 dark:text-zinc-400">{t('phoneHeader')}</label>
                  <input
                     type="text"
                     value={clientPhone}
                     onChange={(e) => setClientPhone(e.target.value)}
                     className="w-full bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-xl py-2.5 px-3 text-zinc-800 dark:text-zinc-200 text-xs focus:border-zinc-950 dark:focus:border-zinc-100 outline-none"
                     placeholder="+504 9999-9999"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400 dark:text-zinc-400">{t('emailHeader')}</label>
                  <input
                    type="email"
                    value={clientEmail}
                    onChange={(e) => setClientEmail(e.target.value)}
                    className="w-full bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-xl py-2.5 px-3 text-zinc-800 dark:text-zinc-200 text-xs focus:border-zinc-950 dark:focus:border-zinc-100 outline-none"
                    placeholder="john@doe.com"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div className="flex flex-col gap-1">
                  <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">{t('addressStreetLabel')}</label>
                  <input
                    type="text"
                    value={clientStreet}
                    onChange={(e) => setClientStreet(e.target.value)}
                    className="w-full bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-xl py-2.5 px-3 text-zinc-800 dark:text-zinc-200 text-xs focus:border-zinc-950 dark:focus:border-zinc-100 outline-none"
                    placeholder={t('addressStreetPlaceholder')}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">{t('addressCityLabel')}</label>
                  <input
                    type="text"
                    value={clientCity}
                    onChange={(e) => setClientCity(e.target.value)}
                    className="w-full bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-xl py-2.5 px-3 text-zinc-800 dark:text-zinc-200 text-xs focus:border-zinc-950 dark:focus:border-zinc-100 outline-none"
                    placeholder={t('addressCityPlaceholder')}
                  />
                </div>
                <p className="col-span-2 text-[10px] text-zinc-500 dark:text-zinc-400 leading-snug">
                  {t('clientCreditContactHint')}
                </p>
              </div>

              <button
                type="submit"
                className="w-full mt-2 bg-zinc-950 hover:bg-zinc-900 text-white dark:bg-white dark:text-zinc-950 dark:hover:bg-zinc-100 font-bold py-2.5 rounded-xl text-xs flex items-center justify-center gap-1 active:scale-95 transition cursor-pointer"
              >
                <Check className="w-4 h-4" /> {t('registerButtonText')}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 2: Settings Drawer */}
      {showSettingsDrawer && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-xs animate-fade-in">
          <div className="w-full max-w-md h-full bg-white dark:bg-zinc-950 border-l border-zinc-200 dark:border-zinc-900 shadow-2xl p-6 flex flex-col justify-between animate-in slide-in-from-right duration-200">
            <div className="flex flex-col gap-6">
              <div className="flex justify-between items-center pb-4 border-b border-zinc-200 dark:border-zinc-900">
                <h2 className="text-base font-bold text-zinc-900 dark:text-white flex items-center gap-2">
                  <Settings className="w-5 h-5 text-zinc-500 dark:text-zinc-400 dark:text-zinc-400" />
                  {t('terminalConfigurationHeader')}
                </h2>
                <button 
                  onClick={() => setShowSettingsDrawer(false)}
                  className="p-1.5 hover:bg-zinc-900 rounded-lg text-zinc-500 dark:text-zinc-400 dark:text-zinc-400 hover:text-white transition cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="flex flex-col gap-5 text-left">
                {/* What this terminal cannot do today, re-read on every sync. */}
                <div className="flex flex-col gap-1.5">
                  <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">{t('readinessTitle')}</label>
                  <ReadinessPanel blocking={readiness.blocking} narrowing={readiness.narrowing} known={readiness.known} compact />
                </div>

                {/* Active Store */}
                <div className="flex flex-col gap-1.5">
                  <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400 dark:text-zinc-400">{t('activeStoreLabel')}</label>
                  <div className="w-full bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-900 rounded-xl py-2.5 px-3 text-zinc-800 dark:text-zinc-200 text-xs font-semibold">
                    {activeStore ? `${activeStore.name} (${activeStore.code})` : '—'}
                  </div>
                  <p className="text-[10px] text-zinc-500 dark:text-zinc-400 leading-normal">
                    {t('storeLockedHint')}
                  </p>

                  {!registerMode && (!showRebindPanel ? (
                    <button
                      type="button"
                      onClick={() => {
                        setRebindAccounts(validPaymentBindings(paymentConfig, paymentAccounts));
                        setShowRebindPanel(true);
                      }}
                      className="self-start mt-1 text-[10px] font-bold text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                    >
                      {t('rebindAccounts')}
                    </button>
                  ) : (
                    <div className="mt-2 flex flex-col gap-2 rounded-xl border border-zinc-200 dark:border-zinc-800 p-3 bg-zinc-50/60 dark:bg-zinc-900/40">
                      <PaymentAccountFields config={cashPaymentConfiguration(paymentConfig)} bindings={rebindAccounts} onChange={setRebindAccounts} />
                      <div className="flex gap-2 mt-1">
                        <button
                          type="button"
                          disabled={!hasCashBinding(paymentConfig, rebindAccounts) || cart.length > 0}
                          onClick={async () => {
                            await handleRebindAccounts(rebindAccounts);
                            setShowRebindPanel(false);
                          }}
                          className="flex-1 bg-zinc-950 dark:bg-white text-white dark:text-zinc-950 disabled:opacity-40 font-bold py-2 rounded-lg text-[11px] transition cursor-pointer"
                        >
                          {t('saveButton')}
                        </button>
                        <button
                          type="button"
                          onClick={() => setShowRebindPanel(false)}
                          className="px-3 border border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-400 font-bold py-2 rounded-lg text-[11px] transition cursor-pointer"
                        >
                          {t('cancelButton')}
                        </button>
                      </div>
                      {cart.length > 0 && (
                        <p className="text-[10px] font-bold text-amber-600 dark:text-amber-400">{t('rebindBlockedByCart')}</p>
                      )}
                    </div>
                  ))}
                </div>

                {/* API URL Config */}
                <div className="flex flex-col gap-1.5">
                  <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400 dark:text-zinc-400">{t('apiEndpoint')}</label>
                  <input
                    type="url"
                    value={apiUrl}
                    onChange={(e) => setApiUrl(e.target.value)}
                    className="w-full bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-xl py-2.5 px-3 text-zinc-800 dark:text-zinc-200 text-xs focus:border-zinc-950 dark:focus:border-zinc-100 outline-none"
                    placeholder="http://localhost:8000"
                  />
                </div>

                {/* Printer Port Configuration */}
                <div className="flex flex-col gap-1.5">
                  <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400 dark:text-zinc-400">{t('selectedPrinterPort')}</label>
                  <input
                    type="text"
                    value={printerPort}
                    onChange={(e) => setPrinterPort(e.target.value)}
                    className="w-full bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-xl py-2.5 px-3 text-zinc-800 dark:text-zinc-200 text-xs focus:border-zinc-950 dark:focus:border-zinc-100 outline-none"
                    placeholder={isTauri() ? (navigator.platform.includes('Win') ? 'LPT1' : '/dev/usb/lp0') : 'Standard Console Port'}
                  />
                  <span className="text-[10px] text-zinc-500 dark:text-zinc-400 leading-normal">
                    Enter the path to your USB or Serial COM device (e.g. `/dev/ttyUSB0` or `COM3`). Leave empty for system defaults.
                  </span>
                </div>

                {/* Local Stats */}
                <div className="bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 p-4 rounded-2xl flex flex-col gap-3">
                  <h3 className="text-xs font-bold text-zinc-500 dark:text-zinc-400 dark:text-zinc-400 uppercase tracking-widest flex items-center gap-1.5 border-b border-zinc-200 dark:border-zinc-800/60 pb-2">
                    <Database className="w-3.5 h-3.5" /> Cache Stats
                  </h3>
                  <div className="grid grid-cols-3 gap-2 text-center text-zinc-500 dark:text-zinc-400 dark:text-zinc-400 text-[10px]">
                    <div className="bg-zinc-100 dark:bg-zinc-900/60 p-2.5 rounded-xl border border-zinc-200 dark:border-zinc-900">
                      <p className="text-sm font-black text-white">{dbCounts.productsCount}</p>
                      <p className="mt-0.5 text-zinc-500 dark:text-zinc-400 font-medium">{t('productsCatalog')}</p>
                    </div>
                    <div className="bg-zinc-100 dark:bg-zinc-900/60 p-2.5 rounded-xl border border-zinc-200 dark:border-zinc-900">
                      <p className="text-sm font-black text-white">{dbCounts.clientsCount}</p>
                      <p className="mt-0.5 text-zinc-500 dark:text-zinc-400 font-medium">{t('clientsDirectory')}</p>
                    </div>
                    <div className="bg-zinc-100 dark:bg-zinc-900/60 p-2.5 rounded-xl border border-zinc-200 dark:border-zinc-900">
                      <p className="text-sm font-black text-orange-400">{dbCounts.pendingCount}</p>
                      <p className="mt-0.5 text-zinc-500 dark:text-zinc-400 font-medium">{t('statusPending')}</p>
                    </div>
                    <div className="bg-zinc-100 dark:bg-zinc-900/60 p-2.5 rounded-xl border border-zinc-200 dark:border-zinc-900">
                      <p className="text-sm font-black text-white">{dbCounts.priceListsCount}</p>
                      <p className="mt-0.5 text-zinc-500 dark:text-zinc-400 font-medium">{t('priceListsLabel')}</p>
                    </div>
                    <div className="bg-zinc-100 dark:bg-zinc-900/60 p-2.5 rounded-xl border border-zinc-200 dark:border-zinc-900 col-span-2">
                      <p className="text-sm font-black text-white">{dbCounts.priceListProductsCount}</p>
                      <p className="mt-0.5 text-zinc-500 dark:text-zinc-400 font-medium">{t('priceListPricesLabel')}</p>
                    </div>
                  </div>

                  {/* Sync Diagnostics */}
                  <div className="mt-1 pt-3 border-t border-zinc-200 dark:border-zinc-800/60 text-[10px] text-zinc-500 dark:text-zinc-400 dark:text-zinc-400 flex flex-col gap-2">
                    <div className="flex justify-between items-center">
                      <span className="font-semibold">Sync Status:</span>
                      {dbCounts.lastSyncStatus === 'syncing' && (
                        <span className="text-zinc-700 dark:text-zinc-400 font-bold flex items-center gap-1 animate-pulse">Syncing...</span>
                      )}
                      {dbCounts.lastSyncStatus === 'success' && (
                        <span className="text-emerald-400 font-bold flex items-center gap-1">Success</span>
                      )}
                      {dbCounts.lastSyncStatus === 'failed' && (
                        <span className="text-red-400 font-bold flex items-center gap-1">Failed</span>
                      )}
                      {!dbCounts.lastSyncStatus && (
                        <span className="text-zinc-500 dark:text-zinc-400 font-bold flex items-center gap-1 flex-row">{t('neverSynced')}</span>
                      )}
                    </div>
                    <div className="flex justify-between items-center">
                      <span className="font-semibold">Last Synced:</span>
                      <span>
                        {dbCounts.lastSyncTimestamp 
                          ? new Date(dbCounts.lastSyncTimestamp * 1000).toLocaleString() 
                          : 'Never'}
                      </span>
                    </div>
                    {dbCounts.lastSyncError && (
                      <div className="mt-1 p-2 bg-red-950/20 border border-red-900/40 rounded-lg text-red-400 leading-normal break-all">
                        <p className="font-bold uppercase text-[8px] tracking-wider mb-0.5">Error Detail:</p>
                        {dbCounts.lastSyncError}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>

            <div className="flex flex-col gap-3 pt-6 border-t border-zinc-200 dark:border-zinc-900">
              <button
                onClick={handleSaveSettings}
                className="w-full bg-zinc-950 hover:bg-zinc-900 text-white dark:bg-white dark:text-zinc-950 dark:hover:bg-zinc-100 font-bold py-2.5 rounded-xl text-xs flex items-center justify-center gap-1 active:scale-95 transition cursor-pointer"
              >
                <Check className="w-4 h-4" /> {t('saveConfigurationButton')}
              </button>
              <button
                onClick={() => setShowResetConfirm(true)}
                className="w-full bg-red-950/20 border border-red-900/40 text-red-400 hover:bg-red-950/50 hover:text-red-300 font-bold py-2.5 rounded-xl text-xs flex items-center justify-center gap-1 active:scale-95 transition cursor-pointer"
              >
                <Trash2 className="w-4 h-4" /> {t('purgeLocalCacheButton')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 3: Print Receipt Preview and Success Modal */}
      {showSuccessModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-6 bg-black/60 backdrop-blur-sm animate-fade-in">
          <div className="w-full max-w-lg glass-panel rounded-3xl p-6 shadow-2xl border border-zinc-200 dark:border-zinc-800 text-center flex flex-col items-center gap-5 animate-in fade-in zoom-in-95 duration-150">
            <div className="w-14 h-14 rounded-full bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-200 dark:border-emerald-500/20 text-emerald-600 dark:text-emerald-400 flex items-center justify-center animate-bounce mt-2 shadow-inner glow-emerald">
              <CheckCircle2 className="w-8 h-8" />
            </div>

            <div>
              <h2 className="text-lg font-black text-zinc-900 dark:text-white flex items-center justify-center gap-1.5">
                {t('transactionCompletedHeader')}
              </h2>
              <p className="text-zinc-500 dark:text-zinc-400 text-xs mt-1">{t('drawerTriggeredSub')}</p>
            </div>

            {/* Virtual Thermal Receipt Preview */}
            <div className="w-full flex flex-col gap-1.5 text-left">
              <div className="flex justify-between items-center">
                <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400 flex items-center gap-1">
                  <Receipt className="w-3.5 h-3.5 text-zinc-500 dark:text-zinc-400 dark:text-zinc-400" />
                  {t('thermalPreviewTitle')}
                </span>
                <span className="text-[9px] uppercase font-extrabold text-zinc-700 dark:text-zinc-300 bg-zinc-100 dark:bg-zinc-900 px-2 py-0.5 rounded border border-zinc-200 dark:border-zinc-800">
                  {t('80mmLabel')}
                </span>
              </div>
              <pre className="w-full h-64 bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-2xl p-4 text-[10px] text-zinc-700 dark:text-zinc-400 font-mono overflow-y-auto leading-relaxed select-text select-all">
                {lastPrintedReceipt}
              </pre>
            </div>

            <div className="flex gap-3 w-full">
              <button
                onClick={() => {
                  if (isTauri() && invoke && lastPrintedReceipt) {
                    const encoder = new TextEncoder();
                    const payload = Array.from(encoder.encode(lastPrintedReceipt));
                    invoke('print_raw_escpos', { portPath: printerPort, payload })
                      .then(() => setToast({ message: t('toastPrintSuccess'), type: 'success' }))
                      .catch((e: any) => setToast({ message: t('toastPrintFail', { error: e.message || e }), type: 'error' }));
                  } else {
                    setToast({ message: t('toastRePrintTrigger'), type: 'success' });
                  }
                }}
                className="flex-1 py-3 bg-white hover:bg-zinc-100 dark:bg-zinc-900 dark:hover:bg-zinc-800 border border-zinc-300 dark:border-zinc-800 text-zinc-800 dark:text-zinc-300 font-semibold rounded-xl text-xs flex items-center justify-center gap-1.5 transition active:scale-95 cursor-pointer"
              >
                <Receipt className="w-3.5 h-3.5" /> {t('reprintReceiptButton')}
              </button>
              <button
                onClick={() => setShowSuccessModal(false)}
                className="flex-1 py-3 bg-zinc-950 hover:bg-zinc-900 text-white dark:bg-white dark:text-zinc-950 dark:hover:bg-zinc-100 font-bold rounded-xl text-xs flex items-center justify-center gap-1.5 transition active:scale-95 cursor-pointer glow-neutral"
              >
                <Check className="w-3.5 h-3.5" /> {t('startNewOrderButton')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Floating UI Toast Message */}
      {toast && (
        <div className={`fixed bottom-6 right-6 z-50 max-w-sm p-4 rounded-2xl shadow-xl flex items-center gap-3 border animate-in slide-in-from-bottom-4 duration-200 select-all ${
          toast.type === 'error'
            ? 'bg-red-600 border-red-700 shadow-red-900/25'
            : 'glass-panel border-indigo-500/20'
        }`}>
          <div className={`w-2.5 h-2.5 rounded-full shrink-0 ${toast.type === 'success' ? 'bg-emerald-400 animate-pulse' : 'bg-white'}`} />
          <span className={`text-xs font-semibold ${toast.type === 'error' ? 'text-white' : 'text-zinc-800 dark:text-zinc-200'}`}>{toast.message}</span>
        </div>
      )}

      {closingRegister && (
        <CloseRegisterDialog
          held={closingRegister}
          storeName={activeStore?.name ?? null}
          cartHasItems={cart.length > 0}
          isOnline={isOnline}
          pushQueue={() => pushLocalInvoices()}
          print={text => printText(text)}
          onClose={() => setClosingRegister(null)}
          onClosed={() => { setClosingRegister(null); navigate('/'); }}
        />
      )}

      {/* Logout Confirmation Modal */}
      {showLogoutConfirm && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-6 bg-black/75 backdrop-blur-sm">
          <div className="w-full max-w-sm glass-panel rounded-3xl p-6 shadow-2xl border border-zinc-200 dark:border-zinc-800 text-center flex flex-col items-center gap-4 animate-in fade-in zoom-in-95 duration-150 animate-fade-in">
            <div className="w-12 h-12 rounded-full bg-indigo-500/10 border border-indigo-500/20 text-zinc-700 dark:text-zinc-400 flex items-center justify-center">
              <LogOut className="w-6 h-6 animate-pulse" />
            </div>
            <div>
              <h3 className="text-base font-bold text-white">{t('confirmLogoutHeader')}</h3>
              <p className="text-zinc-500 dark:text-zinc-400 dark:text-zinc-400 text-xs mt-1 leading-relaxed">
                {heldRegister
                  ? t('logoutWithRegisterDescription', { register: heldRegister.drawer?.name || heldRegister.session_number || '—' })
                  : t('logoutWarningDescription')}
              </p>
              {cart.length > 0 && (
                <p className="text-zinc-500 dark:text-zinc-400 text-xs mt-2 leading-relaxed">
                  {t('logoutCartHeldDescription', { count: cart.length })}
                </p>
              )}
              {heldRegister && (
                <button
                  type="button"
                  onClick={() => { setShowLogoutConfirm(false); setClosingRegister(heldRegister); }}
                  className="mt-3 text-xs font-bold text-red-600 dark:text-red-400 hover:underline"
                >
                  {t('registerCloseAction')}
                </button>
              )}
            </div>
            <div className="flex gap-3 w-full mt-2">
              <button
                onClick={() => setShowLogoutConfirm(false)}
                className="flex-1 py-2.5 bg-zinc-900 hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 text-zinc-500 dark:text-zinc-400 dark:text-zinc-400 font-bold rounded-xl text-xs transition active:scale-95 cursor-pointer"
              >
                {t('cancelButtonText')}
              </button>
              <button
                onClick={handleLogout}
                className="flex-1 py-2.5 bg-zinc-950 hover:bg-zinc-900 text-white dark:bg-white dark:text-zinc-950 dark:hover:bg-zinc-100 font-bold rounded-xl text-xs transition active:scale-95 cursor-pointer glow-neutral"
              >
                {t('logoutButtonText')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Database Reset Confirmation Modal */}
      {showResetConfirm && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-6 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-sm glass-panel rounded-3xl p-6 shadow-2xl border border-red-500/30 text-center flex flex-col items-center gap-4 animate-in fade-in zoom-in-95 duration-150 animate-fade-in">
            <div className="w-12 h-12 rounded-full bg-red-500/10 border border-red-500/20 text-red-400 flex items-center justify-center">
              <Trash2 className="w-6 h-6 animate-pulse" />
            </div>
            <div>
              <h3 className="text-base font-bold text-red-400">{t('purgeCacheHeader')}</h3>
              <p className="text-zinc-500 dark:text-zinc-400 dark:text-zinc-400 text-xs mt-1 leading-relaxed">
                {t('purgeWarningDescription')}
              </p>
            </div>
            <div className="flex gap-3 w-full mt-2">
              <button
                onClick={() => setShowResetConfirm(false)}
                className="flex-1 py-2.5 bg-zinc-900 hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 text-zinc-500 dark:text-zinc-400 dark:text-zinc-400 font-bold rounded-xl text-xs transition active:scale-95 cursor-pointer"
              >
                {t('cancelButtonText')}
              </button>
              <button
                onClick={handleResetDb}
                className="flex-1 py-2.5 bg-red-600 hover:bg-red-500 text-white font-bold rounded-xl text-xs transition active:scale-95 cursor-pointer shadow-lg shadow-red-600/20"
              >
                {t('purgeAllButton')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* PAGE: Client Details */}
      {selectedClientDetails && (
        <div className="fixed inset-0 z-50 overflow-y-auto bg-zinc-50 dark:bg-zinc-950">
          <div className="w-full max-w-6xl min-h-full mx-auto p-8 flex flex-col justify-between animate-in fade-in duration-200">
            <div className="flex flex-col gap-6">
              <div className="flex justify-between items-center pb-4 border-b border-zinc-200 dark:border-zinc-900">
                <h2 className="text-xl font-black text-zinc-900 dark:text-white flex items-center gap-2">
                  <User className="w-5 h-5 text-zinc-700 dark:text-zinc-400" />
                  {t('clientsDirectory')}
                </h2>
                <button 
                  onClick={() => setSelectedClientDetails(null)}
                  className="px-3 py-2 hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded-lg text-zinc-700 dark:text-zinc-300 transition cursor-pointer flex items-center gap-2 text-xs font-bold"
                >
                  <ArrowLeft className="w-4 h-4" /> {t('backToList')}
                </button>
              </div>

              <div className="flex flex-col gap-5 text-left">
                <div className="flex flex-col gap-1">
                  <span className="text-[10px] font-bold text-zinc-500 dark:text-zinc-400 uppercase">{t('fullNameHeader')}</span>
                  <span className="text-lg font-bold text-zinc-900 dark:text-white">{selectedClientDetails.name}</span>
                </div>
                <div className="flex flex-col gap-1">
                  <span className="text-[10px] font-bold text-zinc-500 dark:text-zinc-400 uppercase">{t('taxIdLabel')}</span>
                  <span className="text-xs font-mono font-semibold text-zinc-700 dark:text-zinc-300">
                    {selectedClientDetails.identification_number || 'Walk-In'}
                  </span>
                </div>
                <div className="flex flex-col gap-1">
                  <span className="text-[10px] font-bold text-zinc-500 dark:text-zinc-400 uppercase">{t('phoneHeader')}</span>
                  <span className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">{selectedClientDetails.phone || '—'}</span>
                </div>
                <div className="flex flex-col gap-1">
                  <span className="text-[10px] font-bold text-zinc-500 dark:text-zinc-400 uppercase">{t('emailHeader')}</span>
                  <span className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">{selectedClientDetails.email || '—'}</span>
                </div>
                <div className="flex flex-col gap-1">
                  <span className="text-[10px] font-bold text-zinc-500 dark:text-zinc-400 uppercase">{t('priceListLabel') || 'Lista de Precios'}</span>
                  <span className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                    {priceLists.find(pl => pl.id === selectedClientDetails.price_list_id)?.name || 'General (Estándar)'}
                  </span>
                </div>
                <div className="flex flex-col gap-1">
                  <span className="text-[10px] font-bold text-zinc-500 dark:text-zinc-400 uppercase">{t('lastUpdated')}</span>
                  <span className="text-xs font-semibold text-zinc-500 dark:text-zinc-400 dark:text-zinc-400">
                    {new Date(selectedClientDetails.updated_at).toLocaleString()}
                  </span>
                </div>
              </div>
            </div>

            <div className="flex flex-col gap-3 pt-6 border-t border-zinc-200 dark:border-zinc-900">
              <button
                type="button"
                onClick={() => {
                  setEditingClient(selectedClientDetails);
                  setEditClientName(selectedClientDetails.name);
                  setEditClientPhone(selectedClientDetails.phone || '');
                  setEditClientEmail(selectedClientDetails.email || '');
                  setEditClientIdent(selectedClientDetails.identification_number || '');
                  setEditClientPriceListId(selectedClientDetails.price_list_id);
                }}
                className="w-full bg-zinc-900 hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-400 hover:text-indigo-300 font-bold py-2.5 rounded-xl text-xs flex items-center justify-center gap-1 active:scale-95 transition cursor-pointer"
              >
                <Edit className="w-4 h-4" /> {t('editClientHeader')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedClientId(selectedClientDetails.id);
                  setSelectedClientDetails(null);
                  setActiveTab('checkout');
                  setToast({ message: t('toastAssignedBilling', { name: selectedClientDetails.name }), type: 'success' });
                }}
                className="w-full bg-zinc-950 hover:bg-zinc-900 text-white dark:bg-white dark:text-zinc-950 dark:hover:bg-zinc-100 font-bold py-2.5 rounded-xl text-xs flex items-center justify-center gap-1 active:scale-95 transition cursor-pointer glow-neutral"
              >
                <Check className="w-4 h-4" /> {t('selectBillingButton')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL: Edit Client */}
      {editingClient && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center p-6 bg-black/60 backdrop-blur-sm animate-fade-in">
          <div className="w-full max-w-md glass-panel rounded-3xl p-6 shadow-2xl border border-zinc-200 dark:border-zinc-800 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex justify-between items-center pb-4 border-b border-zinc-200 dark:border-zinc-900">
              <h2 className="text-base font-bold text-white flex items-center gap-2">
                <Edit className="w-5 h-5 text-zinc-700 dark:text-zinc-400" />
                {t('editClientHeader')}
              </h2>
              <button 
                onClick={() => setEditingClient(null)}
                className="p-1.5 hover:bg-zinc-900 rounded-lg text-zinc-500 dark:text-zinc-400 dark:text-zinc-400 hover:text-white transition cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleEditClientSubmit} className="flex flex-col gap-4 mt-4 text-left">
              <div className="flex flex-col gap-1">
                <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400 dark:text-zinc-400">{t('fullNameHeader')} *</label>
                <input
                  type="text"
                  required
                  value={editClientName}
                  onChange={(e) => setEditClientName(e.target.value)}
                  className="w-full bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-xl py-2.5 px-3 text-zinc-800 dark:text-zinc-200 text-xs focus:border-zinc-950 dark:focus:border-zinc-100 outline-none"
                />
              </div>

              <div className="flex flex-col gap-1">
                <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400 dark:text-zinc-400">{t('taxIdLabel')}</label>
                <input
                  type="text"
                  value={editClientIdent}
                  onChange={(e) => setEditClientIdent(e.target.value)}
                  className="w-full bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-xl py-2.5 px-3 text-zinc-800 dark:text-zinc-200 text-xs focus:border-zinc-950 dark:focus:border-zinc-100 outline-none"
                />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div className="flex flex-col gap-1">
                  <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400 dark:text-zinc-400">{t('phoneHeader')}</label>
                  <input
                    type="text"
                    value={editClientPhone}
                    onChange={(e) => setEditClientPhone(e.target.value)}
                    className="w-full bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-xl py-2.5 px-3 text-zinc-800 dark:text-zinc-200 text-xs focus:border-zinc-950 dark:focus:border-zinc-100 outline-none"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400 dark:text-zinc-400">{t('emailHeader')}</label>
                  <input
                    type="email"
                    value={editClientEmail}
                    onChange={(e) => setEditClientEmail(e.target.value)}
                    className="w-full bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-xl py-2.5 px-3 text-zinc-800 dark:text-zinc-200 text-xs focus:border-zinc-950 dark:focus:border-zinc-100 outline-none"
                  />
                </div>
              </div>
              
              <div className="flex flex-col gap-1">
                <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400 dark:text-zinc-400">{t('priceListLabel') || 'Lista de Precios'}</label>
                <select
                  value={editClientPriceListId || ''}
                  onChange={(e) => setEditClientPriceListId(e.target.value || null)}
                  className="w-full bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-xl py-2.5 px-3 text-zinc-800 dark:text-zinc-200 text-xs focus:border-zinc-950 dark:focus:border-zinc-100 outline-none"
                >
                  <option value="">{t('defaultPriceListOption') || 'Precio General'}</option>
                  {priceLists.filter(isActivePriceList).map(pl => (
                    <option key={pl.id} value={pl.id}>
                      {pl.name}
                    </option>
                  ))}
                </select>
              </div>

              <button
                type="submit"
                className="w-full mt-2 bg-zinc-950 hover:bg-zinc-900 text-white dark:bg-white dark:text-zinc-950 dark:hover:bg-zinc-100 font-bold py-2.5 rounded-xl text-xs flex items-center justify-center gap-1 active:scale-95 transition cursor-pointer"
              >
                <Check className="w-4 h-4" /> {t('saveConfigurationButton') || 'Save Changes'}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* PAGE: Invoice Details */}
      {selectedInvoiceDetails && (
        <div className="fixed inset-0 z-50 overflow-y-auto bg-zinc-50 dark:bg-zinc-950">
          <div className="w-full max-w-6xl min-h-full mx-auto p-8 flex flex-col justify-between animate-in fade-in duration-200 text-left">
            <div className="flex flex-col gap-6 overflow-hidden h-full">
              <div className="flex justify-between items-center pb-4 border-b border-zinc-200 dark:border-zinc-900">
                <h2 className="text-xl font-black text-zinc-900 dark:text-white flex items-center gap-2">
                  <Receipt className="w-5 h-5 text-zinc-700 dark:text-zinc-400" />
                  {t('viewInvoiceHeader')}
                </h2>
                <button 
                  onClick={() => setSelectedInvoiceDetails(null)}
                  className="px-3 py-2 hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded-lg text-zinc-700 dark:text-zinc-300 transition cursor-pointer flex items-center gap-2 text-xs font-bold"
                >
                  <ArrowLeft className="w-4 h-4" /> {t('backToList')}
                </button>
              </div>

              <div className="flex flex-col gap-4 overflow-y-auto pr-1 scrollbar flex-1">
                {/* Meta details */}
                <div className="grid grid-cols-2 gap-4 bg-zinc-50/50 dark:bg-zinc-950/40 p-4 rounded-2xl border border-zinc-200 dark:border-zinc-800/60 text-xs">
                  <div className="flex flex-col gap-0.5">
                    <span className="text-[10px] text-zinc-500 dark:text-zinc-400 font-bold uppercase">{t('referenceLabel')}</span>
                    <span className="font-mono font-bold text-zinc-800 dark:text-zinc-200 break-all">{selectedInvoiceDetails.id}</span>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <span className="text-[10px] text-zinc-500 dark:text-zinc-400 font-bold uppercase">{t('dateTimeLabel')}</span>
                    <span className="text-zinc-700 dark:text-zinc-300 font-semibold">{new Date(selectedInvoiceDetails.created_at).toLocaleString()}</span>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <span className="text-[10px] text-zinc-500 dark:text-zinc-400 font-bold uppercase">{t('paymentChannelHeader')}</span>
                    <span className="font-bold text-zinc-700 dark:text-zinc-400 uppercase">{selectedInvoiceDetails.payment_method}</span>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <span className="text-[10px] text-zinc-500 dark:text-zinc-400 font-bold uppercase">{t('syncStatusHeader')}</span>
                    <span>
                      {documentStatus(selectedInvoiceDetails) === 'synced' && (
                        <span className="text-emerald-600 dark:text-emerald-400 font-bold">{t('statusSynced')}</span>
                      )}
                      {documentStatus(selectedInvoiceDetails) === 'pending' && (
                        <span className="text-orange-600 dark:text-orange-400 font-bold">{t('statusPending')}</span>
                      )}
                      {selectedInvoiceDetails.sync_status === 'syncing' && (
                        <span className="text-blue-600 dark:text-blue-400 font-bold">{t('statusSyncing')}</span>
                      )}
                      {selectedInvoiceDetails.sync_status === 'failed' && (
                        <span className="text-red-600 dark:text-red-400 font-bold">{t('statusFailed')}</span>
                      )}
                    </span>
                  </div>
                </div>

                {selectedInvoiceDetails.sync_warning && (
                  <div role="status" className="p-4 rounded-2xl border border-amber-200 dark:border-amber-900/50 bg-amber-50 dark:bg-amber-950/20 flex gap-3">
                    <AlertCircle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                    <div className="min-w-0 flex-1">
                      <h3 className="text-xs font-black text-amber-700 dark:text-amber-300">{t('syncWarningDetailTitle')}</h3>
                      <p className="text-xs leading-relaxed text-amber-700 dark:text-amber-400 mt-1">{selectedInvoiceDetails.sync_warning}</p>
                    </div>
                  </div>
                )}

                {['failed', 'blocked'].includes(documentStatus(selectedInvoiceDetails)) && selectedInvoiceDetails.sync_error && (
                  <div role="alert" className="p-4 rounded-2xl border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/20 flex gap-3">
                    <AlertCircle className="w-5 h-5 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
                    <div className="min-w-0 flex-1">
                      <h3 className="text-xs font-black text-red-700 dark:text-red-300">{t('syncErrorDetailTitle')}</h3>
                      <p className="text-xs leading-relaxed text-red-600 dark:text-red-400 mt-1 whitespace-pre-wrap">{selectedInvoiceDetails.sync_error}</p>
                      {documentStatus(selectedInvoiceDetails) === 'blocked' && (
                        <p className="text-[11px] font-bold text-red-700 dark:text-red-300 mt-2">{t('syncBlockedExplain')}</p>
                      )}
                      <p className="text-[10px] text-red-500 dark:text-red-500 mt-2">
                        {t('syncAttemptsLabel')}: {selectedInvoiceDetails.sync_attempts || 0}
                        {selectedInvoiceDetails.last_sync_attempt_at ? ` · ${new Date(selectedInvoiceDetails.last_sync_attempt_at).toLocaleString()}` : ''}
                      </p>
                      <div className="flex flex-wrap gap-2 mt-3">
                        <button
                          type="button"
                          onClick={() => handleRetryInvoice(selectedInvoiceDetails)}
                          disabled={!isOnline || retryingInvoiceId === selectedInvoiceDetails.id}
                          className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 disabled:opacity-40 text-white text-[11px] font-bold flex items-center gap-1.5 transition cursor-pointer"
                        >
                          <RefreshCw className={`w-3.5 h-3.5 ${retryingInvoiceId === selectedInvoiceDetails.id ? 'animate-spin' : ''}`} />
                          {t('syncRetryNow')}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleVoidAndRering(selectedInvoiceDetails)}
                          className="px-3 py-1.5 rounded-lg border border-red-300 dark:border-red-800 text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-900/30 text-[11px] font-bold transition cursor-pointer"
                        >
                          {t('syncVoidDocument')}
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {/* Billing Address Card */}
                <div className="bg-zinc-50/50 dark:bg-zinc-950/40 p-4 rounded-2xl border border-zinc-200 dark:border-zinc-800/60 text-xs">
                  <h3 className="font-bold text-zinc-500 dark:text-zinc-400 uppercase text-[9px] mb-2 tracking-wider">{t('billedToLabel')}</h3>
                  <div className="flex flex-col gap-1">
                    <p className="font-bold text-zinc-800 dark:text-zinc-200">{documentName(selectedInvoiceDetails)}</p>
                    <p className="text-zinc-500 dark:text-zinc-400 dark:text-zinc-400">ID: {selectedInvoiceDetails.client_id}</p>
                  </div>
                </div>

                {/* Invoice Items Table */}
                <div className="border border-zinc-200 dark:border-zinc-900 rounded-2xl bg-zinc-50/50 dark:bg-zinc-950/40 overflow-hidden">
                  <div className="p-3 bg-white dark:bg-zinc-950 font-bold text-zinc-500 dark:text-zinc-400 dark:text-zinc-400 uppercase text-[9px] tracking-wider border-b border-zinc-200 dark:border-zinc-900 flex justify-between">
                    <span>{t('itemsHeader')}</span>
                    <span>Subtotal</span>
                  </div>
                  <div className="flex flex-col divide-y divide-zinc-900/60">
                    {selectedInvoiceDetails.items.map((item, index) => (
                      <InvoiceItemRow key={index} item={item} t={t} />
                    ))}
                  </div>
                </div>

                {/* Calculations Summary */}
                <div className="flex flex-col gap-2 p-4 bg-zinc-50/50 dark:bg-zinc-950/40 border border-zinc-200 dark:border-zinc-800/60 rounded-2xl text-xs font-sans">
                  <div className="flex justify-between text-zinc-500 dark:text-zinc-400 dark:text-zinc-400 font-medium">
                    <span>{t('subtotalLabel')}</span>
                    <span>{(selectedInvoiceDetails.total - selectedInvoiceDetails.tax_amount + selectedInvoiceDetails.discount_amount).toFixed(2)}</span>
                  </div>
                  {selectedInvoiceDetails.discount_amount > 0 && (
                    <div className="flex justify-between text-red-400 font-medium">
                      <span>{t('discountLabel')}</span>
                      <span>-{selectedInvoiceDetails.discount_amount.toFixed(2)}</span>
                    </div>
                  )}
                  <div className="flex justify-between text-zinc-500 dark:text-zinc-400 dark:text-zinc-400 font-medium">
                    <span>{t('taxLabel')}</span>
                    <span>{selectedInvoiceDetails.tax_amount.toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between text-white font-extrabold text-sm border-t border-dashed border-zinc-200 dark:border-zinc-900 pt-2 mt-2">
                    <span>{t('totalLabel')}</span>
                    <span className="text-zinc-700 dark:text-zinc-400 font-black">{selectedInvoiceDetails.total.toFixed(2)}</span>
                  </div>
                </div>
              </div>
            </div>

            <div className="flex gap-3 pt-6 border-t border-zinc-200 dark:border-zinc-900">
              {canModifyInvoice(selectedInvoiceDetails) && (
                <>
                  <button
                    type="button"
                    onClick={() => handleEditInvoice(selectedInvoiceDetails)}
                    className="px-4 border border-blue-200 dark:border-blue-900 text-blue-700 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/30 font-bold py-2.5 rounded-xl text-xs flex items-center justify-center gap-1.5 cursor-pointer transition"
                  >
                    <Edit className="w-4 h-4" /> {t('editInvoiceButton')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setInvoicePendingDelete(selectedInvoiceDetails)}
                    className="px-4 border border-red-200 dark:border-red-900 text-red-700 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 font-bold py-2.5 rounded-xl text-xs flex items-center justify-center gap-1.5 cursor-pointer transition"
                  >
                    <Trash2 className="w-4 h-4" /> {t('deleteInvoiceButton')}
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => reprintInvoice(selectedInvoiceDetails)}
                className="flex-1 bg-zinc-950 hover:bg-zinc-900 text-white dark:bg-white dark:text-zinc-950 dark:hover:bg-zinc-100 font-bold py-2.5 rounded-xl text-xs flex items-center justify-center gap-1.5 cursor-pointer transition active:scale-95 glow-neutral"
              >
                <Receipt className="w-4 h-4" /> {t('reprintReceiptButton')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL: Delete unsynced invoice */}
      {invoicePendingDelete && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center p-6 bg-black/60 backdrop-blur-sm">
          <div className="w-full max-w-md bg-white dark:bg-zinc-950 rounded-3xl p-6 shadow-2xl border border-zinc-200 dark:border-zinc-800 text-left">
            <div className="w-11 h-11 rounded-full bg-red-100 dark:bg-red-950/40 text-red-600 dark:text-red-400 flex items-center justify-center mb-4">
              <Trash2 className="w-5 h-5" />
            </div>
            <h2 className="text-base font-black text-zinc-900 dark:text-white">{t('deleteInvoiceConfirmTitle')}</h2>
            <p className="text-xs leading-relaxed text-zinc-600 dark:text-zinc-400 mt-2">{t('deleteInvoiceConfirmDescription')}</p>
            <p className="mt-3 px-3 py-2 rounded-lg bg-zinc-100 dark:bg-zinc-900 font-mono text-[10px] text-zinc-700 dark:text-zinc-300 break-all">{invoicePendingDelete.id}</p>
            <div className="flex gap-3 mt-6">
              <button onClick={() => setInvoicePendingDelete(null)} className="flex-1 py-2.5 rounded-xl border border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-300 text-xs font-bold hover:bg-zinc-100 dark:hover:bg-zinc-900">
                {t('cancelButtonText')}
              </button>
              <button onClick={handleDeleteInvoice} className="flex-1 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold flex items-center justify-center gap-2">
                <Trash2 className="w-4 h-4" /> {t('deleteInvoiceButton')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* PAGE: Quote Details */}
      {selectedQuoteDetails && (
        <div className="fixed inset-0 z-50 overflow-y-auto bg-zinc-50 dark:bg-zinc-950">
          <div className="w-full max-w-6xl min-h-full mx-auto p-8 flex flex-col justify-between animate-in fade-in duration-200 text-left">
            <div className="flex flex-col gap-6 overflow-hidden h-full">
              <div className="flex justify-between items-center pb-4 border-b border-zinc-200 dark:border-zinc-900">
                <h2 className="text-xl font-black text-zinc-900 dark:text-white flex items-center gap-2">
                  <FileText className="w-5 h-5 text-zinc-700 dark:text-zinc-400" />
                  {t('viewQuoteHeader')}
                </h2>
                <button 
                  onClick={() => setSelectedQuoteDetails(null)}
                  className="px-3 py-2 hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded-lg text-zinc-700 dark:text-zinc-300 transition cursor-pointer flex items-center gap-2 text-xs font-bold"
                >
                  <ArrowLeft className="w-4 h-4" /> {t('backToList')}
                </button>
              </div>

              <div className="flex flex-col gap-4 overflow-y-auto pr-1 scrollbar flex-1 text-xs">
                {/* Meta details */}
                <div className="grid grid-cols-2 gap-4 bg-zinc-50/50 dark:bg-zinc-950/40 p-4 rounded-2xl border border-zinc-200 dark:border-zinc-800/60">
                  <div className="flex flex-col gap-0.5">
                    <span className="text-[10px] text-zinc-500 dark:text-zinc-400 font-bold uppercase">{t('quoteReference')}</span>
                    <span className="font-mono font-bold text-zinc-800 dark:text-zinc-200 break-all">{selectedQuoteDetails.id}</span>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <span className="text-[10px] text-zinc-500 dark:text-zinc-400 font-bold uppercase">{t('dateCompiled')}</span>
                    <span className="text-zinc-700 dark:text-zinc-300 font-semibold">{new Date(selectedQuoteDetails.created_at).toLocaleString()}</span>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <span className="text-[10px] text-zinc-500 dark:text-zinc-400 font-bold uppercase">{t('validUntilLabel')}</span>
                    <span className="font-bold text-orange-400">{new Date(selectedQuoteDetails.valid_until).toLocaleDateString()}</span>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <span className="text-[10px] text-zinc-500 dark:text-zinc-400 font-bold uppercase">{t('lastUpdated')}</span>
                    <span className="text-zinc-700 dark:text-zinc-300 font-semibold">{new Date(selectedQuoteDetails.updated_at).toLocaleString()}</span>
                  </div>
                </div>

                {selectedQuoteDetails.sync_status === 'failed' && selectedQuoteDetails.sync_error && (
                  <div role="alert" className="p-4 rounded-2xl border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/20 flex gap-3">
                    <AlertCircle className="w-5 h-5 text-red-600 dark:text-red-400 shrink-0" />
                    <div>
                      <h3 className="text-xs font-black text-red-700 dark:text-red-300">{t('quoteSyncErrorTitle')}</h3>
                      <p className="text-xs text-red-600 dark:text-red-400 mt-1">{selectedQuoteDetails.sync_error}</p>
                    </div>
                  </div>
                )}

                {/* Billed Client Card */}
                <div className="bg-zinc-50/50 dark:bg-zinc-950/40 p-4 rounded-2xl border border-zinc-200 dark:border-zinc-800/60">
                  <h3 className="font-bold text-zinc-500 dark:text-zinc-400 dark:text-zinc-400 uppercase text-[9px] mb-2 tracking-wider">Client</h3>
                  <p className="font-bold text-zinc-800 dark:text-zinc-200">{getClientName(selectedQuoteDetails.client_id)}</p>
                </div>

                {/* Optional notes */}
                {selectedQuoteDetails.notes && (
                  <div className="bg-zinc-50/50 dark:bg-zinc-950/40 p-4 rounded-2xl border border-zinc-200 dark:border-zinc-800/60 flex flex-col gap-1">
                    <span className="text-[9px] text-zinc-500 dark:text-zinc-400 font-bold uppercase">{t('quoteNotesLabel')}</span>
                    <p className="text-zinc-700 dark:text-zinc-300 italic">"{selectedQuoteDetails.notes}"</p>
                  </div>
                )}

                {/* Quote Items list */}
                <div className="border border-zinc-200 dark:border-zinc-900 rounded-2xl bg-zinc-50/50 dark:bg-zinc-950/40 overflow-hidden">
                  <div className="p-3 bg-white dark:bg-zinc-950 font-bold text-zinc-500 dark:text-zinc-400 dark:text-zinc-400 uppercase text-[9px] tracking-wider border-b border-zinc-200 dark:border-zinc-900 flex justify-between">
                    <span>{t('itemsHeader')}</span>
                    <span>Subtotal</span>
                  </div>
                  <div className="flex flex-col divide-y divide-zinc-900/60">
                    {selectedQuoteDetails.items.map((item, index) => (
                      <InvoiceItemRow key={index} item={item} t={t} />
                    ))}
                  </div>
                </div>

                {/* Breakdown Summary */}
                <div className="flex flex-col gap-2 p-4 bg-zinc-50/50 dark:bg-zinc-950/40 border border-zinc-200 dark:border-zinc-800/60 rounded-2xl font-sans">
                  <div className="flex justify-between text-zinc-500 dark:text-zinc-400 dark:text-zinc-400 font-medium">
                    <span>{t('subtotalLabel')}</span>
                    <span>{(selectedQuoteDetails.total - selectedQuoteDetails.tax_amount + selectedQuoteDetails.discount_amount).toFixed(2)}</span>
                  </div>
                  {selectedQuoteDetails.discount_amount > 0 && (
                    <div className="flex justify-between text-red-400 font-medium">
                      <span>{t('discountLabel')}</span>
                      <span>-{selectedQuoteDetails.discount_amount.toFixed(2)}</span>
                    </div>
                  )}
                  <div className="flex justify-between text-zinc-500 dark:text-zinc-400 dark:text-zinc-400 font-medium">
                    <span>{t('taxLabel')}</span>
                    <span>{selectedQuoteDetails.tax_amount.toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between text-white font-extrabold text-sm border-t border-dashed border-zinc-200 dark:border-zinc-900 pt-2 mt-2">
                    <span>{t('totalLabel')}</span>
                    <span className="text-zinc-700 dark:text-zinc-400 font-black">{selectedQuoteDetails.total.toFixed(2)}</span>
                  </div>
                </div>
              </div>
            </div>

            <div className="flex gap-3 pt-6 border-t border-zinc-200 dark:border-zinc-900">
              <button
                type="button"
                onClick={() => handleConvertQuoteToInvoice(selectedQuoteDetails)}
                className="flex-1 bg-zinc-950 hover:bg-zinc-900 text-white dark:bg-white dark:text-zinc-950 dark:hover:bg-zinc-100 font-bold py-2.5 rounded-xl text-xs flex items-center justify-center gap-1.5 active:scale-95 transition cursor-pointer"
              >
                <Receipt className="w-4 h-4" /> {t('convertToInvoice')}
              </button>
              {selectedQuoteDetails.is_synced !== 1 && selectedQuoteDetails.sync_status !== 'syncing' && (
                <button
                  type="button"
                  onClick={() => {
                    setEditingQuote(selectedQuoteDetails);
                    setEditQuoteNotes(selectedQuoteDetails.notes || '');
                    const days = Math.round((new Date(selectedQuoteDetails.valid_until).getTime() - new Date(selectedQuoteDetails.created_at).getTime()) / (1000 * 60 * 60 * 24));
                    setEditQuoteValidityDays(days > 0 ? days : 15);
                  }}
                  className="flex-1 bg-zinc-900 hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-400 hover:text-indigo-300 font-bold py-2.5 rounded-xl text-xs flex items-center justify-center gap-1 active:scale-95 transition cursor-pointer"
                >
                  <Edit className="w-4 h-4" /> {t('quoteNotesLabel')} / Validez
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  handleConvertQuoteToOrder(selectedQuoteDetails);
                  setSelectedQuoteDetails(null);
                }}
                className="flex-1 bg-zinc-950 hover:bg-zinc-900 text-white dark:bg-white dark:text-zinc-950 dark:hover:bg-zinc-100 font-bold py-2.5 rounded-xl text-xs flex items-center justify-center gap-1.5 cursor-pointer transition active:scale-95 glow-neutral"
              >
                <ShoppingCart className="w-4 h-4" /> {t('convertQuoteToOrder')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL: Edit Quote Notes & Validity */}
      {editingQuote && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center p-6 bg-black/60 backdrop-blur-sm animate-fade-in">
          <div className="w-full max-w-md glass-panel rounded-3xl p-6 shadow-2xl border border-zinc-200 dark:border-zinc-800 animate-in fade-in zoom-in-95 duration-150 text-left">
            <div className="flex justify-between items-center pb-4 border-b border-zinc-200 dark:border-zinc-900">
              <h2 className="text-base font-bold text-white flex items-center gap-2">
                <Edit className="w-5 h-5 text-zinc-700 dark:text-zinc-400" />
                Editar Cotización
              </h2>
              <button 
                onClick={() => setEditingQuote(null)}
                className="p-1.5 hover:bg-zinc-900 rounded-lg text-zinc-500 dark:text-zinc-400 dark:text-zinc-400 hover:text-white transition cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleEditQuoteSubmit} className="flex flex-col gap-4 mt-4">
              <div className="flex flex-col gap-1">
                <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400 dark:text-zinc-400">{t('quoteNotesLabel')}</label>
                <textarea
                  value={editQuoteNotes}
                  onChange={(e) => setEditQuoteNotes(e.target.value)}
                  className="w-full bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-xl py-2.5 px-3 text-zinc-800 dark:text-zinc-200 text-xs focus:border-zinc-950 dark:focus:border-zinc-100 outline-none h-20 resize-none"
                  placeholder="Escriba notas adicionales..."
                />
              </div>

              <div className="flex flex-col gap-1">
                <label className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400 dark:text-zinc-400">{t('validityDaysLabel')}</label>
                <select
                  value={editQuoteValidityDays}
                  onChange={(e) => setEditQuoteValidityDays(parseInt(e.target.value))}
                  className="w-full bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-900 rounded-xl py-2.5 px-3 text-zinc-700 dark:text-zinc-300 text-xs focus:border-zinc-950 dark:focus:border-zinc-100 outline-none cursor-pointer"
                >
                  <option value={7}>7 {t('days')}</option>
                  <option value={15}>15 {t('days')}</option>
                  <option value={30}>30 {t('days')}</option>
                </select>
              </div>

              <button
                type="submit"
                className="w-full mt-2 bg-zinc-950 hover:bg-zinc-900 text-white dark:bg-white dark:text-zinc-950 dark:hover:bg-zinc-100 font-bold py-2.5 rounded-xl text-xs flex items-center justify-center gap-1 active:scale-95 transition cursor-pointer"
              >
                <Check className="w-4 h-4" /> {t('saveConfigurationButton') || 'Guardar'}
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
