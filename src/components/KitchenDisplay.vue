<script setup>
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue';
import { usePosStore } from '../store/usePosStore';
import { subscribeOrders } from '../lib/realtime.js';
import { useToast } from '../lib/useToast.js';
import { remainingQuantity } from '../../shared/orderAdjustments.js';

const { state, updateOrderStatus: saveStatus, updateOrderDriver, fetchDrivers, applyOrderUpdate } = usePosStore();
const toast = useToast();

// Shows the server's reason when a change is refused (e.g. cancelling a paid order).
async function updateOrderStatus(orderId, status) {
  const ok = await saveStatus(orderId, status);
  if (!ok) toast.error(state.orderError || 'That change did not go through');
}

// Lines still to make: voided and refunded units are left off.
function kitchenLines(order) {
  return order.items
    .map((item) => ({ ...item, left: remainingQuantity(item) }))
    .filter((item) => item.left > 0);
}

const activeOrders = computed(() =>
  state.orders
    .filter((order) => ['pending', 'preparing', 'ready'].includes(order.status))
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
);

// Staff recovery for deliveries stuck on the road (e.g. the driver's phone died).
const onTheRoad = computed(() =>
  state.orders
    .filter((order) => order.status === 'out_for_delivery')
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
);

function markDelivered(order) {
  if (!window.confirm(`Mark order #${order.orderNumber} as delivered?`)) return;
  updateOrderStatus(order.id, 'completed');
}

function cancelOnTheRoad(order) {
  if (!window.confirm(`Cancel order #${order.orderNumber}? It is already out for delivery.`)) return;
  updateOrderStatus(order.id, 'cancelled');
}

const counts = computed(() => ({
  pending: state.orders.filter((o) => o.status === 'pending').length,
  preparing: state.orders.filter((o) => o.status === 'preparing').length,
  ready: state.orders.filter((o) => o.status === 'ready').length,
}));

function getTimeSince(dateString) {
  const diffMs = Date.now() - new Date(dateString).getTime();
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return 'Just now';
  if (mins === 1) return '1 min ago';
  return `${mins} mins ago`;
}

function nextStatus(status) {
  if (status === 'pending') return 'preparing';
  if (status === 'preparing') return 'ready';
  return 'completed';
}

function nextLabel(status) {
  if (status === 'pending') return 'Start Preparing';
  if (status === 'preparing') return 'Mark Ready';
  return 'Complete Order';
}

// Delivery orders are completed by the driver, not the kitchen.
function canAdvance(order) {
  return !(order.status === 'ready' && order.orderType === 'delivery');
}

// ── Driver assignment ──────────────────────────────────────────────────────────

const drivers = ref([]);
const selectedDriver = reactive({}); // orderId -> driver user id
const assigning = reactive({});

async function loadDrivers() {
  try {
    drivers.value = await fetchDrivers();
  } catch {
    // Keep the previous list so an assignment in progress isn't lost.
    toast.error('Could not load drivers');
  }
}

function driverLabel(d) {
  return `${d.name} (${d.activeStops} stop${d.activeStops === 1 ? '' : 's'})`;
}

async function assignDriver(order) {
  const driverUserId = Number(selectedDriver[order.id]);
  if (!driverUserId) return;
  assigning[order.id] = true;
  try {
    await updateOrderDriver(order.id, driverUserId);
    toast.success(`Order #${order.orderNumber} is on its way`);
  } catch (err) {
    toast.error(err.message || 'Could not assign driver');
  } finally {
    assigning[order.id] = false;
    loadDrivers();
  }
}

// ── Realtime (Ably) ──────────────────────────────────────────────────────────

let unsubscribe;
onMounted(async () => {
  loadDrivers();
  unsubscribe = await subscribeOrders({
    newOrder: (order) => {
      state.orders.push(order);
    },
    orderStatusUpdated: ({ orderId, status }) => {
      const o = state.orders.find((o) => o.id === orderId);
      if (o) o.status = status;
    },
    orderDriverAssigned: ({ orderId, driverUserId, driverName, driverPhone }) => {
      const o = state.orders.find((o) => o.id === orderId);
      if (o) { o.driverUserId = driverUserId; o.driverName = driverName; o.driverPhone = driverPhone; }
      loadDrivers();
    },
    driverRouteUpdated: () => loadDrivers(),
    orderAdjusted: (order) => applyOrderUpdate(order),
  });
});

onUnmounted(() => {
  if (unsubscribe) unsubscribe();
});
</script>

<template>
  <div class="c-page">
    <div>
      <h1 class="c-title">Kitchen Display</h1>
      <p class="text-ink-muted">Monitor and manage active orders</p>
    </div>

    <div v-if="!activeOrders.length" class="bg-surface rounded-xl border p-12 text-center text-ink-muted">
      No active orders.
    </div>

    <div v-else class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
      <div
        v-for="order in activeOrders"
        :key="order.id"
        class="bg-surface border-2 rounded-xl p-4"
        :class="{
          'border-warning/30': order.status === 'pending',
          'border-primary/30': order.status === 'preparing',
          'border-positive/30': order.status === 'ready',
        }"
      >
        <div class="flex items-start justify-between mb-3">
          <div>
            <h2 class="font-semibold">Order #{{ order.orderNumber }}</h2>
            <p class="text-xs text-ink-muted">{{ getTimeSince(order.createdAt) }}</p>
          </div>
          <div class="flex items-center gap-2">
            <span v-if="order.orderType === 'delivery'" class="text-xs px-2 py-1 rounded-full bg-primary/10 text-primary-text">Delivery</span>
            <span class="text-xs px-2 py-1 rounded-full bg-surface-sunken uppercase">{{ order.status }}</span>
          </div>
        </div>

        <div class="text-sm mb-3">
          <span v-if="order.orderType === 'delivery'">
            To: <span class="font-semibold">{{ order.deliveryAddress || 'N/A' }}</span>
          </span>
          <span v-else>Table: <span class="font-semibold">{{ order.tableNumber || 'N/A' }}</span></span>
        </div>

        <div class="space-y-1 mb-3">
          <div v-for="(item, idx) in kitchenLines(order)" :key="idx" class="text-sm flex justify-between bg-surface-sunken px-2 py-1 rounded-md">
            <span>{{ item.name }}</span>
            <span>x{{ item.left }}</span>
          </div>
        </div>

        <p v-if="order.notes" class="text-sm bg-warning/10 border border-warning/30 rounded-md p-2 mb-3">{{ order.notes }}</p>

        <div class="flex gap-2">
          <button
            v-if="canAdvance(order)"
            class="flex-1 px-3 py-2 rounded-lg border hover:bg-surface-sunken"
            @click="updateOrderStatus(order.id, nextStatus(order.status))"
          >
            {{ nextLabel(order.status) }}
          </button>
          <button
            v-if="order.status === 'pending' || (order.status === 'ready' && order.orderType === 'delivery')"
            class="px-3 py-2 rounded-lg border border-danger/30 text-danger hover:bg-danger/10"
            @click="updateOrderStatus(order.id, 'cancelled')"
          >
            Cancel
          </button>
        </div>

        <!-- Driver assignment — delivery orders marked ready -->
        <div v-if="order.status === 'ready' && order.orderType === 'delivery'" class="mt-3 border-t pt-3 space-y-2">
          <p class="text-sm text-ink-muted">Waiting for a driver</p>
          <div v-if="drivers.length" class="flex gap-2">
            <select
              v-model="selectedDriver[order.id]"
              class="flex-1 border rounded-md px-2 py-1 text-sm"
              :aria-label="`Driver for order ${order.orderNumber}`"
            >
              <option :value="undefined" disabled>Choose a driver</option>
              <option v-for="d in drivers" :key="d.id" :value="d.id">{{ driverLabel(d) }}</option>
            </select>
            <button
              class="px-3 py-1 rounded-md bg-positive text-white text-sm disabled:opacity-50"
              :disabled="!selectedDriver[order.id] || assigning[order.id]"
              @click="assignDriver(order)"
            >
              {{ assigning[order.id] ? 'Assigning…' : 'Assign' }}
            </button>
          </div>
          <p v-else class="text-xs text-ink-subtle">No active drivers. Add one in User Management.</p>
        </div>
      </div>
    </div>

    <!-- On the road — staff can complete or cancel a stuck delivery -->
    <div v-if="onTheRoad.length" class="space-y-3">
      <h2 class="text-xl font-semibold">On the road</h2>
      <div class="bg-surface rounded-xl border divide-y">
        <div
          v-for="order in onTheRoad"
          :key="order.id"
          class="p-4 flex flex-col md:flex-row md:items-center gap-3"
        >
          <div class="flex-1 text-sm space-y-1">
            <p class="font-semibold">Order #{{ order.orderNumber }}<span v-if="order.customerName" class="font-normal text-ink-muted"> · {{ order.customerName }}</span></p>
            <p class="text-ink-muted">Driver: <span class="text-ink">{{ order.driverName || 'Unknown' }}</span></p>
            <p class="text-ink-muted">{{ order.deliveryAddress || 'No address notes' }}</p>
          </div>
          <div class="flex gap-2">
            <button
              class="px-3 py-2 rounded-lg border hover:bg-surface-sunken"
              @click="markDelivered(order)"
            >
              Mark delivered
            </button>
            <button
              class="px-3 py-2 rounded-lg border border-danger/30 text-danger hover:bg-danger/10"
              @click="cancelOnTheRoad(order)"
            >
              Cancel
            </button>
          </div>
        </div>
      </div>
    </div>

    <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
      <div class="bg-surface rounded-xl border p-4">
        <p class="text-sm text-ink-muted">Pending</p>
        <p class="text-2xl font-bold text-warning">{{ counts.pending }}</p>
      </div>
      <div class="bg-surface rounded-xl border p-4">
        <p class="text-sm text-ink-muted">Preparing</p>
        <p class="text-2xl font-bold text-primary-text">{{ counts.preparing }}</p>
      </div>
      <div class="bg-surface rounded-xl border p-4">
        <p class="text-sm text-ink-muted">Ready</p>
        <p class="text-2xl font-bold text-positive-text">{{ counts.ready }}</p>
      </div>
    </div>
  </div>
</template>
