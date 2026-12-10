<script setup>
import { ref, computed, watch, onMounted, onUnmounted } from 'vue';
import { usePosStore }   from '../../store/usePosStore.js';
import { useCartStore }  from '../../store/useCartStore.js';
import { useToast }      from '../../lib/useToast.js';
import { subscribeMenu } from '../../lib/realtime.js';
import { needsCustomization } from '../../../shared/menuOptions.js';
import { isCategoryOpen, hoursFor, BREAKFAST, DEFAULT_RESTAURANT_TZ } from '../../../shared/menuHours.js';
import { onlineOrderingStatus } from '../../../shared/storeHours.js';
import UiChip            from '../ui/UiChip.vue';
import UiSkeleton        from '../ui/UiSkeleton.vue';
import UiEmptyState      from '../ui/UiEmptyState.vue';
import MenuItemCard      from './MenuItemCard.vue';
import ItemCustomizeSheet from './ItemCustomizeSheet.vue';

const store = usePosStore();
const cart  = useCartStore();
const toast = useToast();

const selectedCategory = ref('All');
const sheetOpen        = ref(false);
const sheetItemId      = ref(null);
// Read through the store so a live refresh updates the open sheet.
const sheetItem = computed(
  () => store.state.menuItems.find((i) => i.id === sheetItemId.value) || null
);

// ── On mount: load public menu if not yet loaded, subscribe to live changes ───

function reconcileCart() {
  if (!cart.state.items.length) return;
  const { removed } = cart.reconcileWithMenu(store.orderableMenu());
  if (removed.length) {
    toast.info(
      `${removed.join(', ')} ${removed.length === 1 ? 'is' : 'are'} no longer available and ${removed.length === 1 ? 'was' : 'were'} removed from your cart.`,
    );
  }
}

async function onMenuChanged() {
  await store.refreshMenu();
  reconcileCart();
}

let unsubscribeMenu = null;
let disposed = false;

onMounted(async () => {
  clock = setInterval(() => { now.value = new Date(); }, 60_000);
  if (cart.consumeResetNotice()) toast.info('Your cart was cleared because the menu changed.');
  if (!store.state.menuItems.length) {
    await store.loadPublic();
    reconcileCart();
  }
  try {
    const unsubscribe = await subscribeMenu(onMenuChanged);
    if (disposed) unsubscribe();
    else unsubscribeMenu = unsubscribe;
  } catch (err) {
    console.warn('Live menu updates unavailable:', err);
  }
});

onUnmounted(() => {
  disposed = true;
  clearInterval(clock);
  if (unsubscribeMenu) unsubscribeMenu();
});

// ── Derived data ──────────────────────────────────────────────────────────────

// Breakfast items are hidden while staff have breakfast switched off.
const isBreakfast = (item) => String(item.category || '').toLowerCase() === BREAKFAST.category.toLowerCase();
const shownItems = computed(() =>
  store.state.menuItems.filter(
    (i) => i.available && (store.state.storeSettings.breakfastEnabled || !isBreakfast(i)),
  ),
);

const categories = computed(() => {
  const cats = [...new Set(shownItems.value.map((i) => i.category))];
  return ['All', ...cats];
});

// A category that disappears (e.g. breakfast switched off) falls back to All.
watch(categories, (cats) => {
  if (!cats.includes(selectedCategory.value)) selectedCategory.value = 'All';
});

const filteredItems = computed(() => {
  if (selectedCategory.value === 'All') return shownItems.value;
  return shownItems.value.filter((i) => i.category === selectedCategory.value);
});

// Serving hours (breakfast). Re-checked every minute.
const RESTAURANT_TZ = import.meta.env.VITE_RESTAURANT_TZ || DEFAULT_RESTAURANT_TZ;
const now = ref(new Date());
let clock = null;
function closedLabel(item) {
  const options = { breakfastEnabled: store.state.storeSettings.breakfastEnabled };
  if (isCategoryOpen(item.category, now.value, RESTAURANT_TZ, options)) return '';
  return `Served ${hoursFor(item.category).label}`;
}

// Online ordering hours and the staff switch. Browsing stays open.
const onlineStatus = computed(() =>
  onlineOrderingStatus(store.state.storeSettings, now.value, RESTAURANT_TZ),
);

// ── Cart actions ──────────────────────────────────────────────────────────────

function onAdd(item) {
  cart.addLine({ menuItemId: item.id, name: item.name, price: Number(item.price), choiceIds: [] });
  toast.success(`${item.name} added to cart`);
}

function onCustomize(item) {
  if (item.soldOut || closedLabel(item)) return;
  if (!needsCustomization(item)) {
    onAdd(item);
    return;
  }
  sheetItemId.value = item.id;
  sheetOpen.value = true;
}

function onSheetConfirm(payload) {
  cart.addLine(payload);
  toast.success(`${payload.name} added to cart`);
  sheetOpen.value = false;
  sheetItemId.value = null;
}

function onSheetClose() {
  sheetOpen.value = false;
}
</script>

<template>
  <div class="mb">

    <!-- ── Category chips ───────────────────────────────────────────────────── -->
    <nav class="mb__chips" aria-label="Filter by category">
      <UiChip
        v-for="cat in categories"
        :key="cat"
        :selected="selectedCategory === cat"
        @click="selectedCategory = cat"
      >{{ cat }}</UiChip>
    </nav>

    <p v-if="!onlineStatus.open" class="c-notice c-notice--warning mb__closed" role="status">
      {{ onlineStatus.message }} You can still look through the menu.
    </p>

    <!-- ── Loading skeleton (8 cards) ───────────────────────────────────────── -->
    <div
      v-if="store.state.loading"
      class="mb__grid"
      aria-busy="true"
      aria-label="Loading menu items"
    >
      <div v-for="n in 8" :key="n" class="mb__skel-card">
        <UiSkeleton
          width="100%"
          height="140px"
          :radius="'var(--radius-lg) var(--radius-lg) 0 0'"
        />
        <div class="mb__skel-body">
          <UiSkeleton width="70%" height="1rem" />
          <UiSkeleton width="90%" height="0.75rem" />
          <UiSkeleton width="40%" height="1rem" />
        </div>
      </div>
    </div>

    <!-- ── Empty state ──────────────────────────────────────────────────────── -->
    <UiEmptyState
      v-else-if="filteredItems.length === 0"
      icon="search"
      title="No items found"
      description="Try a different category or check back later."
    />

    <!-- ── Item grid ────────────────────────────────────────────────────────── -->
    <div v-else class="mb__grid">
      <MenuItemCard
        v-for="item in filteredItems"
        :key="item.id"
        :item="item"
        :closed-label="closedLabel(item)"
        @add="onCustomize"
        @customize="onCustomize"
      />
    </div>

    <!-- ── Customization sheet ──────────────────────────────────────────────── -->
    <ItemCustomizeSheet
      :open="sheetOpen"
      :item="sheetItem"
      @close="onSheetClose"
      @confirm="onSheetConfirm"
    />

  </div>
</template>

<style scoped>
.mb {
  display: flex;
  flex-direction: column;
}

/* ── Chip row ─────────────────────────────────────────────────────────────── */
.mb__chips {
  position: sticky;
  top: 0;
  z-index: 10;
  display: flex;
  overflow-x: auto;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-5);
  background: var(--surface);
  border-bottom: 1px solid var(--line);
  scrollbar-width: none;
}

.mb__chips::-webkit-scrollbar {
  display: none;
}

/* ── Closed notice ────────────────────────────────────────────────────────── */
.mb__closed {
  margin: var(--space-4) var(--space-5) 0;
}

/* ── Grid ─────────────────────────────────────────────────────────────────── */
.mb__grid {
  display: grid;
  grid-template-columns: 1fr;
  gap: var(--row-gap, var(--space-4));
  padding: var(--space-5);
}

/* 2 columns at 480px+ */
@media (min-width: 480px) {
  .mb__grid { grid-template-columns: repeat(2, 1fr); }
}

/* 3 columns at 768px+ */
@media (min-width: 768px) {
  .mb__grid { grid-template-columns: repeat(3, 1fr); }
}

/* 4 columns at 1200px+ */
@media (min-width: 1200px) {
  .mb__grid { grid-template-columns: repeat(4, 1fr); }
}

/* ── Skeleton card ────────────────────────────────────────────────────────── */
.mb__skel-card {
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  overflow: hidden;
  background: var(--surface-raised);
}

.mb__skel-body {
  padding: var(--card-pad, 16px);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
</style>
