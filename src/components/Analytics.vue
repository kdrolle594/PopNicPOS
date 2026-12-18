<script setup>
import { computed, onMounted, ref } from 'vue';
import { Bar, Doughnut, Line } from 'vue-chartjs';
import {
  ArcElement,
  BarElement,
  CategoryScale,
  Chart as ChartJS,
  Legend,
  LineElement,
  LinearScale,
  PointElement,
  Tooltip,
} from 'chart.js';
import { usePosStore } from '../store/usePosStore';
import { netTotal, netQuantity } from '../../shared/orderAdjustments.js';

ChartJS.register(ArcElement, BarElement, CategoryScale, Legend, LineElement, LinearScale, PointElement, Tooltip);

const { state } = usePosStore();
const timeRange = ref('month');

// ── Design-token helpers ────────────────────────────────────────
function chartPalette() {
  const styles = getComputedStyle(document.documentElement);
  return [1, 2, 3, 4, 5].map((n) => styles.getPropertyValue(`--chart-${n}`).trim());
}

function withAlpha(hex, alpha) {
  if (!hex || !hex.startsWith('#')) return 'transparent';
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

// Read tokens once on mount — not inside reactive computed to avoid DOM reads on every cycle.
const palette = ref([]);
const inkMuted = ref('');
const lineToken = ref('');

onMounted(() => {
  const styles = getComputedStyle(document.documentElement);
  palette.value = chartPalette();
  inkMuted.value = styles.getPropertyValue('--ink-muted').trim();
  lineToken.value = styles.getPropertyValue('--line').trim();
});

// ── Data computeds ───────────────────────────────────────────────
const cutoff = computed(() => {
  const now = new Date();
  const date = new Date();
  if (timeRange.value === 'week') date.setDate(now.getDate() - 7);
  if (timeRange.value === 'month') date.setMonth(now.getMonth() - 1);
  if (timeRange.value === 'year') date.setFullYear(now.getFullYear() - 1);
  return date;
});

const filteredOrders = computed(() =>
  state.orders.filter(
    (order) => order.status !== 'cancelled' && new Date(order.createdAt) >= cutoff.value
  )
);

// Voids and refunds made in the range, including ones that cancelled an order.
const adjustments = computed(() =>
  state.orders
    .flatMap((order) => (order.adjustments || []).map((a) => ({ ...a, orderNumber: order.orderNumber })))
    .filter((a) => new Date(a.createdAt) >= cutoff.value)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
);

const adjustmentStats = computed(() => {
  const sum = (kind) => adjustments.value.filter((a) => a.kind === kind).reduce((s, a) => s + a.amount, 0);
  const count = (kind) => adjustments.value.filter((a) => a.kind === kind).length;
  return {
    refunds: sum('refund'),
    refundCount: count('refund'),
    voids: sum('void'),
    voidCount: count('void'),
    recent: adjustments.value.slice(0, 8),
  };
});

const stats = computed(() => {
  // Revenue is what the store kept: refunds come off.
  const totalRevenue = filteredOrders.value.reduce((sum, order) => sum + netTotal(order), 0);
  const totalCost = filteredOrders.value.reduce((sum, order) => {
    const orderCost = order.items.reduce((lineSum, item) => {
      const menuItem = state.menuItems.find((menu) => menu.id === item.menuItemId);
      return lineSum + (menuItem?.cost || 0) * netQuantity(item);
    }, 0);
    return sum + orderCost;
  }, 0);

  const totalOrders = filteredOrders.value.length;
  const completedOrders = filteredOrders.value.filter((order) => order.status === 'completed').length;
  const profit = totalRevenue - totalCost;

  return {
    totalRevenue,
    totalOrders,
    completedOrders,
    avgOrderValue: totalOrders ? totalRevenue / totalOrders : 0,
    profit,
    profitMargin: totalRevenue ? (profit / totalRevenue) * 100 : 0,
  };
});

const topSellingItems = computed(() => {
  const map = new Map();

  filteredOrders.value.forEach((order) => {
    order.items.forEach((item) => {
      const sold = netQuantity(item);
      if (!sold) return;
      const existing = map.get(item.menuItemId) || { name: item.name, quantity: 0, revenue: 0 };
      map.set(item.menuItemId, {
        name: item.name,
        quantity: existing.quantity + sold,
        revenue: existing.revenue + item.price * sold,
      });
    });
  });

  return Array.from(map.values()).sort((a, b) => b.revenue - a.revenue).slice(0, 10);
});

const revenueTrend = computed(() => {
  const buckets = new Map();

  filteredOrders.value.forEach((order) => {
    const date = new Date(order.createdAt);
    let key = '';

    if (timeRange.value === 'week') {
      key = date.toLocaleDateString('en-US', { weekday: 'short' });
    } else if (timeRange.value === 'month') {
      key = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    } else {
      key = date.toLocaleDateString('en-US', { month: 'short', year: '2-digit' });
    }

    const current = buckets.get(key) || { revenue: 0, orders: 0 };
    buckets.set(key, {
      revenue: current.revenue + netTotal(order),
      orders: current.orders + 1,
    });
  });

  const rows = Array.from(buckets.entries()).map(([label, values]) => ({
    label,
    revenue: Number(values.revenue.toFixed(2)),
    orders: values.orders,
  }));

  return rows.slice(-12);
});

const categorySales = computed(() => {
  const map = new Map();

  filteredOrders.value.forEach((order) => {
    order.items.forEach((item) => {
      const menuItem = state.menuItems.find((menu) => menu.id === item.menuItemId);
      const category = menuItem?.category || 'Other';
      map.set(category, (map.get(category) || 0) + item.price * netQuantity(item));
    });
  });

  return Array.from(map.entries())
    .map(([name, revenue]) => ({ name, revenue: Number(revenue.toFixed(2)) }))
    .sort((a, b) => b.revenue - a.revenue);
});

const paymentMethodData = computed(() => {
  const map = new Map();

  filteredOrders.value.forEach((order) => {
    if (!order.paymentMethod) return;
    map.set(order.paymentMethod, (map.get(order.paymentMethod) || 0) + 1);
  });

  return Array.from(map.entries()).map(([method, count]) => ({
    method: method.charAt(0).toUpperCase() + method.slice(1),
    count,
  }));
});

// ── Chart data — consume palette in order ───────────────────────
const lineChartData = computed(() => {
  const color = palette.value[0] || '';
  return {
    labels: revenueTrend.value.map((row) => row.label),
    datasets: [
      {
        label: 'Revenue',
        data: revenueTrend.value.map((row) => row.revenue),
        borderColor: color,
        backgroundColor: withAlpha(color, 0.2),
        tension: 0.25,
        fill: true,
      },
    ],
  };
});

const barChartData = computed(() => ({
  labels: topSellingItems.value.map((item) => item.name),
  datasets: [
    {
      label: 'Revenue',
      data: topSellingItems.value.map((item) => Number(item.revenue.toFixed(2))),
      backgroundColor: palette.value[0] || undefined,
      borderRadius: 6,
    },
  ],
}));

const categoryChartData = computed(() => ({
  labels: categorySales.value.map((row) => row.name),
  datasets: [
    {
      data: categorySales.value.map((row) => row.revenue),
      backgroundColor: categorySales.value.map((_, i) => palette.value[i % Math.max(palette.value.length, 1)] || undefined),
    },
  ],
}));

const paymentChartData = computed(() => ({
  labels: paymentMethodData.value.map((row) => row.method),
  datasets: [
    {
      data: paymentMethodData.value.map((row) => row.count),
      backgroundColor: paymentMethodData.value.map((_, i) => palette.value[i % Math.max(palette.value.length, 1)] || undefined),
    },
  ],
}));

// ── Chart options — chrome from tokens ──────────────────────────
const sharedOptions = computed(() => ({
  responsive: true,
  maintainAspectRatio: false,
  plugins: {
    legend: {
      display: true,
      position: 'bottom',
      labels: { color: inkMuted.value || undefined },
    },
  },
}));

const lineOptions = computed(() => ({
  ...sharedOptions.value,
  scales: {
    y: {
      beginAtZero: true,
      ticks: { color: inkMuted.value || undefined },
      grid: { color: lineToken.value || undefined },
    },
    x: {
      ticks: { color: inkMuted.value || undefined },
      grid: { color: lineToken.value || undefined },
    },
  },
}));

const barOptions = computed(() => ({
  ...sharedOptions.value,
  plugins: {
    ...sharedOptions.value.plugins,
    legend: { display: false },
  },
  scales: {
    y: {
      beginAtZero: true,
      ticks: { color: inkMuted.value || undefined },
      grid: { color: lineToken.value || undefined },
    },
    x: {
      ticks: { color: inkMuted.value || undefined },
      grid: { color: lineToken.value || undefined },
    },
  },
}));
</script>

<template>
  <div class="c-page">
    <div class="flex items-center justify-between gap-4">
      <div>
        <h1 class="c-title">Analytics &amp; Reports</h1>
        <p class="text-ink-muted">Track business performance</p>
      </div>
      <select v-model="timeRange" class="c-input w-auto">
        <option value="week">Last 7 Days</option>
        <option value="month">Last 30 Days</option>
        <option value="year">Last Year</option>
      </select>
    </div>

    <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
      <div class="bg-surface rounded-xl border border-line p-4"><p class="text-sm text-ink-muted">Total Revenue</p><p class="text-2xl font-bold">${{ stats.totalRevenue.toFixed(2) }}</p><p class="text-xs text-ink-muted">{{ stats.totalOrders }} orders</p></div>
      <div class="bg-surface rounded-xl border border-line p-4"><p class="text-sm text-ink-muted">Profit</p><p class="text-2xl font-bold text-primary">${{ stats.profit.toFixed(2) }}</p><p class="text-xs text-ink-muted">{{ stats.profitMargin.toFixed(1) }}% margin</p></div>
      <div class="bg-surface rounded-xl border border-line p-4"><p class="text-sm text-ink-muted">Avg Order Value</p><p class="text-2xl font-bold">${{ stats.avgOrderValue.toFixed(2) }}</p></div>
      <div class="bg-surface rounded-xl border border-line p-4"><p class="text-sm text-ink-muted">Completion Rate</p><p class="text-2xl font-bold">{{ stats.totalOrders ? ((stats.completedOrders / stats.totalOrders) * 100).toFixed(1) : 0 }}%</p></div>
    </div>

    <div class="bg-surface rounded-xl border border-line p-4">
      <div class="flex flex-wrap items-baseline justify-between gap-2 mb-3">
        <h2 class="font-semibold">Refunds and voids</h2>
        <p class="text-sm text-ink-muted">
          Refunded <span class="font-semibold text-ink">${{ adjustmentStats.refunds.toFixed(2) }}</span> on {{ adjustmentStats.refundCount }}
          · Voided <span class="font-semibold text-ink">${{ adjustmentStats.voids.toFixed(2) }}</span> on {{ adjustmentStats.voidCount }}
        </p>
      </div>
      <ul v-if="adjustmentStats.recent.length" class="space-y-1">
        <li v-for="a in adjustmentStats.recent" :key="a.id" class="text-sm flex flex-wrap justify-between gap-2 bg-surface-sunken px-2 py-1 rounded-md">
          <span>
            <span class="font-semibold">#{{ a.orderNumber }}</span>
            {{ a.kind === 'void' ? 'Void' : 'Refund' }} · {{ a.reason }}
            <span class="text-ink-muted">· {{ a.createdByName || 'staff' }}, {{ new Date(a.createdAt).toLocaleDateString() }}</span>
          </span>
          <span class="font-semibold">${{ a.amount.toFixed(2) }}</span>
        </li>
      </ul>
      <p v-else class="text-ink-muted text-sm">No refunds or voids in this period.</p>
    </div>

    <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
      <div class="bg-surface rounded-xl border border-line p-4">
        <h2 class="font-semibold mb-4">Revenue Trend</h2>
        <div v-if="revenueTrend.length" class="h-72">
          <Line :data="lineChartData" :options="lineOptions" />
        </div>
        <p v-else class="text-ink-muted text-sm">No trend data.</p>
      </div>

      <div class="bg-surface rounded-xl border border-line p-4">
        <h2 class="font-semibold mb-4">Sales by Category</h2>
        <div v-if="categorySales.length" class="h-72">
          <Doughnut :data="categoryChartData" :options="sharedOptions" />
        </div>
        <p v-else class="text-ink-muted text-sm">No category data.</p>
      </div>
    </div>

    <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
      <div class="bg-surface rounded-xl border border-line p-4">
        <h2 class="font-semibold mb-4">Payment Methods</h2>
        <div v-if="paymentMethodData.length" class="h-72">
          <Doughnut :data="paymentChartData" :options="sharedOptions" />
        </div>
        <p v-else class="text-ink-muted text-sm">No payment data.</p>
      </div>

      <div class="bg-surface rounded-xl border border-line p-4">
        <h2 class="font-semibold mb-4">Top Sellers Revenue</h2>
        <div v-if="topSellingItems.length" class="h-72">
          <Bar :data="barChartData" :options="barOptions" />
        </div>
        <p v-else class="text-ink-muted text-sm">No sales data available.</p>
      </div>
    </div>

    <div class="bg-surface rounded-xl border border-line p-4">
      <h2 class="font-semibold mb-4">Top 10 Best Sellers</h2>
      <div v-if="topSellingItems.length" class="space-y-2">
        <div v-for="(item, index) in topSellingItems" :key="item.name + index" class="flex items-center justify-between border-b border-line pb-2">
          <div class="flex items-center gap-3">
            <span
              class="w-6 h-6 rounded-full text-primary text-xs flex items-center justify-center"
              style="background-color: color-mix(in srgb, var(--primary) 14%, transparent)"
            >{{ index + 1 }}</span>
            <div>
              <p class="font-medium">{{ item.name }}</p>
              <p class="text-xs text-ink-muted">{{ item.quantity }} sold</p>
            </div>
          </div>
          <p class="font-semibold text-positive">${{ item.revenue.toFixed(2) }}</p>
        </div>
      </div>
      <p v-else class="text-ink-muted text-sm">No sales data available.</p>
    </div>
  </div>
</template>
