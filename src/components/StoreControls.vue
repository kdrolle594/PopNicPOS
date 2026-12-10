<script setup>
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { usePosStore } from '../store/usePosStore.js';
import { useToast } from '../lib/useToast.js';
import { onlineOrderingStatus, ONLINE_HOURS } from '../../shared/storeHours.js';
import { BREAKFAST, DEFAULT_RESTAURANT_TZ } from '../../shared/menuHours.js';

// Manager/admin switches for online ordering and the breakfast menu.
// The dashboard is only shown to managers and admins; the server checks too.

const pos = usePosStore();
const toast = useToast();
const settings = computed(() => pos.state.storeSettings);
const saving = ref('');

const RESTAURANT_TZ = import.meta.env.VITE_RESTAURANT_TZ || DEFAULT_RESTAURANT_TZ;
const now = ref(new Date());
let clock = null;
onMounted(() => {
  clock = setInterval(() => { now.value = new Date(); }, 60_000);
  pos.loadStoreSettings();
});
onUnmounted(() => clearInterval(clock));

const onlineLine = computed(() => {
  if (!settings.value.onlineOrderingEnabled) return 'Off. Customers can browse but not order.';
  const status = onlineOrderingStatus(settings.value, now.value, RESTAURANT_TZ);
  return status.open
    ? `On. Taking orders now (${ONLINE_HOURS.label}).`
    : `On, but closed by the clock right now (${ONLINE_HOURS.label}).`;
});

const breakfastLine = computed(() =>
  settings.value.breakfastEnabled
    ? `On. Served ${BREAKFAST.label}.`
    : 'Off. Hidden online and blocked on the POS.',
);

async function flip(key) {
  if (saving.value) return;
  saving.value = key;
  const next = !settings.value[key];
  try {
    await pos.saveStoreSettings({ [key]: next });
    const name = key === 'onlineOrderingEnabled' ? 'Online ordering' : 'Breakfast';
    toast.success(`${name} switched ${next ? 'on' : 'off'}`);
  } catch (err) {
    toast.error(err.message || 'Could not save the switch');
  } finally {
    saving.value = '';
  }
}
</script>

<template>
  <section class="c-card store-controls" aria-labelledby="store-controls-title">
    <h2 id="store-controls-title" class="store-controls__title">Store switches</h2>

    <div class="store-controls__row">
      <div>
        <p class="store-controls__label">Online ordering</p>
        <p class="store-controls__sub">{{ onlineLine }}</p>
      </div>
      <button
        type="button"
        role="switch"
        class="sc-switch"
        :class="{ 'sc-switch--on': settings.onlineOrderingEnabled }"
        :aria-checked="settings.onlineOrderingEnabled"
        aria-label="Online ordering"
        :disabled="saving === 'onlineOrderingEnabled'"
        @click="flip('onlineOrderingEnabled')"
      ><span class="sc-switch__knob" /></button>
    </div>

    <div class="store-controls__row">
      <div>
        <p class="store-controls__label">Breakfast menu</p>
        <p class="store-controls__sub">{{ breakfastLine }}</p>
      </div>
      <button
        type="button"
        role="switch"
        class="sc-switch"
        :class="{ 'sc-switch--on': settings.breakfastEnabled }"
        :aria-checked="settings.breakfastEnabled"
        aria-label="Breakfast menu"
        :disabled="saving === 'breakfastEnabled'"
        @click="flip('breakfastEnabled')"
      ><span class="sc-switch__knob" /></button>
    </div>
  </section>
</template>

<style scoped>
.store-controls {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  margin-bottom: var(--space-5);
}
.store-controls__title {
  margin: 0;
  font-size: 14.5px;
  font-weight: 600;
  color: var(--ink);
}
.store-controls__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
}
.store-controls__label {
  margin: 0;
  font-weight: 600;
  color: var(--ink);
}
.store-controls__sub {
  margin: 2px 0 0;
  font-size: var(--text-small);
  color: var(--ink-muted);
}
.sc-switch {
  flex: none;
  position: relative;
  width: 44px;
  height: 24px;
  border-radius: 999px;
  border: 0;
  padding: 0;
  cursor: pointer;
  background: var(--line);
  transition: background 0.15s ease;
}
.sc-switch--on { background: var(--positive); }
.sc-switch:disabled { opacity: 0.6; cursor: wait; }
.sc-switch:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
.sc-switch__knob {
  position: absolute;
  top: 3px;
  left: 3px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--surface);
  box-shadow: var(--elev-1);
  transition: transform 0.15s ease;
}
.sc-switch--on .sc-switch__knob { transform: translateX(20px); }
</style>
