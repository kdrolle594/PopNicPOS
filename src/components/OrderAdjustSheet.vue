<script setup>
import { computed, ref, watch } from 'vue';
import UiModal from './ui/UiModal.vue';
import UiButton from './ui/UiButton.vue';
import UiChip from './ui/UiChip.vue';
import { remainingQuantity, planAdjustment, REASON_MAX } from '../../shared/orderAdjustments.js';

// Void lines on an unpaid order, or refund all or part of a paid one.
// The parent saves; this sheet only builds the request and previews the amount.
const props = defineProps({
  open: { type: Boolean, required: true },
  order: { type: Object, default: null },
  saving: { type: Boolean, default: false },
});
const emit = defineEmits(['close', 'confirm']);

const PAYMENT_METHODS = [
  { id: 'cash', label: 'Cash' },
  { id: 'card', label: 'Card' },
  { id: 'digital', label: 'Digital' },
];
const QUICK_REASONS = ['Customer changed mind', 'Wrong item', 'Quality issue', 'Entered by mistake', 'Took too long'];

const qty = ref({}); // orderItemId -> units to take off
const reason = ref('');
const restock = ref(false);
const refundFee = ref(false);
const refundMethod = ref('cash');

const kind = computed(() => (props.order?.paidAt ? 'refund' : 'void'));
const lines = computed(() =>
  (props.order?.items || [])
    .filter((i) => i.id != null)
    .map((i) => ({ ...i, left: remainingQuantity(i) }))
    .filter((i) => i.left > 0)
);
const feeLeft = computed(() =>
  props.order && !props.order.deliveryFeeRefunded ? Number(props.order.deliveryFee || 0) : 0
);

watch(() => [props.open, props.order?.id], () => {
  if (!props.open || !props.order) return;
  qty.value = {};
  reason.value = '';
  // Food that hasn't been started can usually go back on the shelf.
  restock.value = props.order.status === 'pending';
  refundFee.value = false;
  refundMethod.value = props.order.paymentMethod || 'cash';
});

function setQty(line, value) {
  qty.value = { ...qty.value, [line.id]: Math.min(line.left, Math.max(0, value)) };
}
function selectAll() {
  qty.value = Object.fromEntries(lines.value.map((l) => [l.id, l.left]));
  if (kind.value === 'refund' && feeLeft.value > 0) refundFee.value = true;
}

const request = computed(() => ({
  kind: kind.value,
  reason: reason.value,
  lines: Object.entries(qty.value)
    .filter(([, n]) => n > 0)
    .map(([orderItemId, quantity]) => ({ orderItemId: Number(orderItemId), quantity })),
  refundDeliveryFee: kind.value === 'refund' && refundFee.value,
  restock: restock.value,
  ...(kind.value === 'refund' ? { refundMethod: refundMethod.value } : {}),
}));

const plan = computed(() => {
  if (!props.order) return null;
  return planAdjustment({
    status: props.order.status,
    paid: Boolean(props.order.paidAt),
    deliveryFee: Number(props.order.deliveryFee || 0),
    deliveryFeeRefunded: Boolean(props.order.deliveryFeeRefunded),
  }, lines.value, { ...request.value, reason: reason.value || 'preview' });
});
const amount = computed(() => (plan.value?.ok ? plan.value.amount : 0));
const anyChosen = computed(() => request.value.lines.length > 0 || request.value.refundDeliveryFee);
const canSave = computed(() => plan.value?.ok && reason.value.trim().length >= 3 && !props.saving);

const outcome = computed(() => {
  if (!plan.value?.ok || !plan.value.whole) return '';
  if (kind.value === 'void') return 'This voids everything left, so the order is cancelled.';
  if (props.order.status === 'completed') return 'This refunds everything left on the order.';
  return 'This refunds everything left, so the order is cancelled and leaves the kitchen.';
});

const title = computed(() =>
  props.order ? `${kind.value === 'void' ? 'Void items on' : 'Refund'} order #${props.order.orderNumber}` : ''
);

function confirm() {
  if (!canSave.value) return;
  emit('confirm', { ...request.value, reason: reason.value.trim() });
}
</script>

<template>
  <UiModal :open="open" :title="title" @close="emit('close')">
    <div v-if="order" class="adj">
      <p class="c-small c-muted">
        <template v-if="kind === 'void'">This order isn't paid yet. Voided items come off the bill.</template>
        <template v-else>Paid by {{ order.paymentMethod || 'unknown method' }}. Give the money back, then record it here.</template>
      </p>

      <div class="adj__head">
        <span class="c-label">Items</span>
        <button class="c-link" type="button" @click="selectAll">Select everything</button>
      </div>
      <ul class="adj__lines">
        <li v-for="line in lines" :key="line.id" class="adj__line">
          <div>
            <p class="adj__name">{{ line.name }}</p>
            <p class="c-caption c-muted c-num">
              {{ line.left }} left · {{ line.paidWithPoints ? 'points' : '$' + line.price.toFixed(2) + ' each' }}
            </p>
          </div>
          <div class="adj__qty">
            <button type="button" class="adj__btn" :aria-label="`One less ${line.name}`" @click="setQty(line, (qty[line.id] || 0) - 1)">−</button>
            <span class="c-num">{{ qty[line.id] || 0 }}</span>
            <button type="button" class="adj__btn" :aria-label="`One more ${line.name}`" @click="setQty(line, (qty[line.id] || 0) + 1)">+</button>
          </div>
        </li>
        <li v-if="!lines.length" class="c-small c-muted">No items left on this order.</li>
      </ul>

      <label v-if="kind === 'refund' && feeLeft > 0" class="adj__check">
        <input v-model="refundFee" type="checkbox" /> Refund the delivery fee (${{ feeLeft.toFixed(2) }})
      </label>
      <label class="adj__check">
        <input v-model="restock" type="checkbox" /> Put these items back in stock
      </label>

      <div v-if="kind === 'refund'">
        <label class="c-label" for="adj-method">Refunded by</label>
        <select id="adj-method" v-model="refundMethod" class="c-select">
          <option v-for="m in PAYMENT_METHODS" :key="m.id" :value="m.id">{{ m.label }}</option>
        </select>
      </div>

      <div>
        <label class="c-label" for="adj-reason">Reason</label>
        <div class="adj__chips">
          <UiChip v-for="r in QUICK_REASONS" :key="r" :selected="reason === r" @click="reason = r">{{ r }}</UiChip>
        </div>
        <textarea
          id="adj-reason" v-model="reason" rows="2" class="c-textarea" :maxlength="REASON_MAX"
          placeholder="Why is this being taken off?"
        />
      </div>

      <p v-if="outcome" class="c-notice c-notice--warning">{{ outcome }}</p>
      <p v-else-if="anyChosen && plan && !plan.ok" class="c-notice c-notice--danger">{{ plan.error }}</p>
    </div>

    <template #footer>
      <UiButton variant="ghost" @click="emit('close')">Close</UiButton>
      <UiButton variant="danger" :loading="saving" :disabled="!canSave" @click="confirm">
        {{ kind === 'void' ? 'Void' : 'Refund' }} ${{ amount.toFixed(2) }}
      </UiButton>
    </template>
  </UiModal>
</template>

<style scoped>
.adj { display: flex; flex-direction: column; gap: var(--space-4); min-width: min(440px, 80vw); }
.adj p { margin: 0; }
.adj__head { display: flex; justify-content: space-between; align-items: center; }
.adj__lines { list-style: none; margin: 0; padding: 0; border-top: 1px solid var(--line); }
.adj__line {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-2) 0;
  border-bottom: 1px solid var(--line);
}
.adj__name { font-weight: var(--weight-medium); }
.adj__qty { display: inline-flex; align-items: center; gap: var(--space-3); }
.adj__btn {
  width: 28px;
  height: 28px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface);
  font: inherit;
  cursor: pointer;
}
.adj__btn:hover { background: var(--surface-sunken); }
.adj__btn:focus-visible { outline: 2px solid var(--primary); outline-offset: 1px; }
.adj__check { display: flex; align-items: center; gap: var(--space-2); font-size: var(--text-small); }
.adj__chips { display: flex; flex-wrap: wrap; gap: var(--space-1); margin-bottom: var(--space-2); }
</style>
