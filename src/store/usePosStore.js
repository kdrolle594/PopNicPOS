import { reactive } from 'vue';
import { getTier } from '../../shared/loyalty.js';
import { DEFAULT_STORE_SETTINGS } from '../../shared/storeHours.js';
import { BREAKFAST } from '../../shared/menuHours.js';

// ── Helpers ────────────────────────────────────────────────────────────────────


async function api(path, options = {}) {
  const base = import.meta.env.VITE_API_URL || '';

  // Attach Auth0 access token when available
  let authHeader = {};
  try {
    const { useAuthStore } = await import('./useAuthStore.js');
    const auth = useAuthStore();
    if (auth.isAuthenticated.value) {
      const token = await auth.getToken();
      authHeader = { Authorization: `Bearer ${token}` };
    }
  } catch {
    // Not authenticated or store not ready — proceed without token (public routes)
  }

  const res = await fetch(`${base}/api${path}`, {
    headers: { 'Content-Type': 'application/json', ...authHeader },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  return res.json();
}

// ── Singleton store ────────────────────────────────────────────────────────────

let storeInstance;

export function usePosStore() {
  if (storeInstance) return storeInstance;

  const state = reactive({
    menuItems: [],
    inventoryItems: [],
    orders: [],
    loyaltyCustomers: [],
    loading: true,
    optionGroups: [],
    orderError: '',
    // Staff switches: online ordering and breakfast (GET /api/store-status).
    storeSettings: { ...DEFAULT_STORE_SETTINGS },
  });

  // ── Store switches ─────────────────────────────────────────────────────────
  // A failed read keeps the last known values; the server still enforces them.

  async function loadStoreSettings() {
    try {
      state.storeSettings = await api('/store-status');
    } catch (err) {
      console.error('Failed to load store status:', err);
    }
  }

  // The menu without breakfast while breakfast is switched off. Used to drop
  // breakfast lines from a customer's cart.
  function orderableMenu() {
    if (state.storeSettings.breakfastEnabled) return state.menuItems;
    const breakfast = BREAKFAST.category.toLowerCase();
    return state.menuItems.filter((i) => String(i.category || '').toLowerCase() !== breakfast);
  }

  // Throws so the dashboard can show the server's message.
  async function saveStoreSettings(patch) {
    state.storeSettings = await api('/store-status', { method: 'PUT', body: patch });
    return state.storeSettings;
  }

  // ── Public (guest) loader ──────────────────────────────────────────────────
  // Fetches only the menu — no auth required. Called by MenuBrowser on mount.

  async function loadPublic() {
    state.loading = true;
    try {
      const [menuItems] = await Promise.all([api('/menu-items'), loadStoreSettings()]);
      state.menuItems = menuItems;
    } catch (err) {
      console.error('Failed to load menu:', err);
    } finally {
      state.loading = false;
    }
  }

  // ── Authenticated loader ───────────────────────────────────────────────────
  // Fetches inventory, orders and customers after staff sign-in.
  // Role-gated endpoints are tolerated via allSettled.

  async function loadAuthenticated() {
    const results = await Promise.allSettled([
      api('/inventory-items'),
      api('/orders'),
      api('/customers'),
    ]);
    const [inventoryItems, orders, loyaltyCustomers] = results;
    if (inventoryItems.status   === 'fulfilled') state.inventoryItems   = inventoryItems.value;
    if (orders.status           === 'fulfilled') state.orders           = orders.value;
    if (loyaltyCustomers.status === 'fulfilled') state.loyaltyCustomers = loyaltyCustomers.value;
  }

  // ── Full loader (kept for existing staff callers) ─────────────────────────
  // Combines loadPublic + loadAuthenticated. Does NOT self-invoke at construction.

  async function loadAll() {
    const results = await Promise.allSettled([
      api('/menu-items'),
      api('/inventory-items'),
      api('/orders'),
      api('/customers'),
      loadStoreSettings(),
    ]);
    const [menuItems, inventoryItems, orders, loyaltyCustomers] = results;
    if (menuItems.status        === 'fulfilled') state.menuItems        = menuItems.value;
    if (inventoryItems.status   === 'fulfilled') state.inventoryItems   = inventoryItems.value;
    if (orders.status           === 'fulfilled') state.orders           = orders.value;
    if (loyaltyCustomers.status === 'fulfilled') state.loyaltyCustomers = loyaltyCustomers.value;
    state.loading = false;
  }

  // ── Live menu refresh ──────────────────────────────────────────────────────
  // Several menuChanged events close together trigger one request.

  let refreshTimer = null;
  let refreshWaiters = [];

  function refreshMenu() {
    return new Promise((resolve) => {
      refreshWaiters.push(resolve);
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(async () => {
        const waiters = refreshWaiters;
        refreshWaiters = [];
        try {
          const [menuItems] = await Promise.all([api('/menu-items'), loadStoreSettings()]);
          state.menuItems = menuItems;
        } catch (err) {
          console.error('Failed to refresh menu:', err);
        }
        waiters.forEach((done) => done());
      }, 300);
    });
  }

  // ── Option groups (manager) ────────────────────────────────────────────────
  // These throw so the editor can show the server's message.

  async function loadOptionGroups() {
    state.optionGroups = await api('/option-groups');
  }

  async function saveOptionGroup(group) {
    const saved = group.id
      ? await api(`/option-groups/${group.id}`, { method: 'PUT', body: group })
      : await api('/option-groups', { method: 'POST', body: group });
    await loadOptionGroups();
    return saved;
  }

  async function deleteOptionGroup(id) {
    await api(`/option-groups/${id}`, { method: 'DELETE' });
    state.optionGroups = state.optionGroups.filter((g) => g.id !== id);
  }

  async function setChoiceEnabled(choiceId, enabled) {
    await api(`/option-choices/${choiceId}`, { method: 'PATCH', body: { enabled } });
    await loadOptionGroups();
  }

  // ── Menu Items ─────────────────────────────────────────────────────────────

  async function addMenuItem(item) {
    try {
      const created = await api('/menu-items', { method: 'POST', body: item });
      state.menuItems = [...state.menuItems, created];
    } catch (err) {
      console.error('Failed to add menu item:', err);
    }
  }

  async function updateMenuItem(item) {
    try {
      const updated = await api(`/menu-items/${item.id}`, { method: 'PUT', body: item });
      state.menuItems = state.menuItems.map((existing) =>
        existing.id === updated.id ? updated : existing
      );
    } catch (err) {
      console.error('Failed to update menu item:', err);
    }
  }

  async function deleteMenuItem(id) {
    try {
      await api(`/menu-items/${id}`, { method: 'DELETE' });
      state.menuItems = state.menuItems.filter((item) => item.id !== id);
    } catch (err) {
      console.error('Failed to delete menu item:', err);
    }
  }

  // ── Inventory ──────────────────────────────────────────────────────────────

  async function addInventoryItem(item) {
    try {
      const created = await api('/inventory-items', { method: 'POST', body: item });
      state.inventoryItems = [...state.inventoryItems, created];
    } catch (err) {
      console.error('Failed to add inventory item:', err);
    }
  }

  async function updateInventoryItem(item) {
    try {
      const updated = await api(`/inventory-items/${item.id}`, { method: 'PUT', body: item });
      state.inventoryItems = state.inventoryItems.map((existing) =>
        existing.id === updated.id ? updated : existing
      );
    } catch (err) {
      console.error('Failed to update inventory item:', err);
    }
  }

  async function deleteInventoryItem(id) {
    try {
      await api(`/inventory-items/${id}`, { method: 'DELETE' });
      state.inventoryItems = state.inventoryItems.filter((item) => item.id !== id);
    } catch (err) {
      console.error('Failed to delete inventory item:', err);
    }
  }

  // ── Orders ─────────────────────────────────────────────────────────────────

  async function addOrder(order) {
    state.orderError = '';
    try {
      const created = await api('/orders', { method: 'POST', body: order });
      state.orders = [...state.orders, created];
      // Re-fetch inventory — tolerated failure (customer role is 403 here)
      try {
        state.inventoryItems = await api('/inventory-items');
      } catch {}
      return created;
    } catch (err) {
      console.error('Failed to place order:', err);
      state.orderError = err.message;
      return null;
    }
  }

  async function updateOrderDriver(orderId, driverUserId) {
    try {
      const claimed = await api(`/orders/${orderId}/driver`, {
        method: 'PUT',
        body: { driverUserId },
      });
      state.orders = state.orders.map((o) =>
        o.id !== orderId ? o : {
          ...o,
          status: claimed.status,
          driverUserId: claimed.driverUserId,
          driverName: claimed.driverName,
          driverPhone: claimed.driverPhone,
        }
      );
      return claimed;
    } catch (err) {
      console.error('Failed to assign driver:', err);
      throw err;
    }
  }

  async function fetchDrivers() {
    return api('/orders/drivers');
  }

  // A cashier takes payment for an unpaid order. Returns the payment record or null.
  async function payOrder(orderId, paymentMethod) {
    state.orderError = '';
    try {
      const payment = await api(`/orders/${orderId}/payment`, { method: 'PUT', body: { paymentMethod } });
      applyPayment(payment);
      return payment;
    } catch (err) {
      console.error('Failed to take payment:', err);
      state.orderError = err.message;
      return null;
    }
  }

  // Merge a payment (from payOrder or the orderPaid realtime event) into state.
  function applyPayment(payment) {
    state.orders = state.orders.map((order) => (order.id === payment.id ? {
      ...order,
      paymentMethod: payment.paymentMethod,
      paidAt: payment.paidAt,
      paidByUserId: payment.paidByUserId,
      paidByName: payment.paidByName,
    } : order));
  }

  // Replace one order with a fresh copy (after a void or refund, or the orderAdjusted event).
  function applyOrderUpdate(updated) {
    if (!updated?.id) return;
    const known = state.orders.some((o) => o.id === updated.id);
    state.orders = known
      ? state.orders.map((o) => (o.id === updated.id ? updated : o))
      : [...state.orders, updated];
  }

  // A manager voids lines on an unpaid order or refunds a paid one.
  // Returns { adjustment, order } or null (the error is in state.orderError).
  async function adjustOrder(orderId, payload) {
    state.orderError = '';
    try {
      const result = await api(`/orders/${orderId}/adjustments`, { method: 'POST', body: payload });
      applyOrderUpdate(result.order);
      if (payload.restock) {
        try {
          state.inventoryItems = await api('/inventory-items');
        } catch {}
      }
      return result;
    } catch (err) {
      console.error('Failed to adjust order:', err);
      state.orderError = err.message;
      return null;
    }
  }

  // Returns true when the change went through; otherwise the server's reason
  // is in state.orderError.
  async function updateOrderStatus(orderId, status) {
    state.orderError = '';
    try {
      await api(`/orders/${orderId}/status`, { method: 'PUT', body: { status } });
      state.orders = state.orders.map((order) => {
        if (order.id !== orderId) return order;
        return {
          ...order,
          status,
          completedAt: status === 'completed' ? new Date().toISOString() : order.completedAt,
        };
      });
      return true;
    } catch (err) {
      console.error('Failed to update order status:', err);
      state.orderError = err.message;
      return false;
    }
  }

  // ── Loyalty Customers ──────────────────────────────────────────────────────

  async function addLoyaltyCustomer(customer) {
    try {
      const created = await api('/customers', { method: 'POST', body: customer });
      state.loyaltyCustomers = [...state.loyaltyCustomers, created];
    } catch (err) {
      console.error('Failed to add customer:', err);
    }
  }

  async function updateLoyaltyCustomer(customer) {
    try {
      const updated = await api(`/customers/${customer.id}`, { method: 'PUT', body: customer });
      state.loyaltyCustomers = state.loyaltyCustomers.map((existing) =>
        existing.id === updated.id ? updated : existing
      );
    } catch (err) {
      console.error('Failed to update customer:', err);
    }
  }

  async function deleteLoyaltyCustomer(id) {
    try {
      await api(`/customers/${id}`, { method: 'DELETE' });
      state.loyaltyCustomers = state.loyaltyCustomers.filter((c) => c.id !== id);
    } catch (err) {
      console.error('Failed to delete customer:', err);
    }
  }

  // A one-time code that lets a counter-only customer join their online
  // account. Throws with the server's message so the screen can show it.
  async function createLinkCode(customerId) {
    return api(`/customers/${customerId}/link-code`, { method: 'POST' });
  }

  // The signed-in customer enters the code from the counter. Returns
  // { linked, profile }; throws with the server's message.
  async function linkCounterAccount(code) {
    return api('/customers/me/link', { method: 'POST', body: { code } });
  }

  async function fetchMe() {
    try {
      return await api('/customers/me');
    } catch (err) {
      console.error('Failed to fetch own profile:', err);
      return null;
    }
  }

  async function updateMe(payload) {
    try {
      return await api('/customers/me', { method: 'PUT', body: payload });
    } catch (err) {
      console.error('Failed to update own profile:', err);
      return null;
    }
  }

  storeInstance = {
    state,
    getTier,
    loadPublic,
    loadAuthenticated,
    loadStoreSettings,
    saveStoreSettings,
    orderableMenu,
    loadAll,
    addOrder,
    updateOrderStatus,
    updateOrderDriver,
    fetchDrivers,
    addMenuItem,
    updateMenuItem,
    deleteMenuItem,
    addInventoryItem,
    updateInventoryItem,
    deleteInventoryItem,
    addLoyaltyCustomer,
    updateLoyaltyCustomer,
    deleteLoyaltyCustomer,
    fetchMe,
    createLinkCode,
    linkCounterAccount,
    payOrder,
    applyPayment,
    applyOrderUpdate,
    adjustOrder,
    updateMe,
    refreshMenu,
    loadOptionGroups,
    saveOptionGroup,
    deleteOptionGroup,
    setChoiceEnabled,
  };

  return storeInstance;
}
