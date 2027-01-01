<script setup>
import { computed, reactive, ref } from 'vue';
import { usePosStore } from '../store/usePosStore';

const { state, addLoyaltyCustomer, updateLoyaltyCustomer, deleteLoyaltyCustomer, getTier, createLinkCode } = usePosStore();

const searchTerm = ref('');
const modalOpen = ref(false);
const editingId = ref('');

const form = reactive({
  name: '',
  phone: '',
  email: '',
  points: 0,
  totalSpent: 0,
  ordersCount: 0,
});

const filteredCustomers = computed(() =>
  state.loyaltyCustomers.filter((customer) => {
    const query = searchTerm.value.toLowerCase();
    return (
      (customer.name || '').toLowerCase().includes(query) ||
      (customer.phone || '').includes(searchTerm.value) ||
      customer.email?.toLowerCase().includes(query)
    );
  })
);

const stats = computed(() => {
  const totalCustomers = state.loyaltyCustomers.length;
  const totalPoints = state.loyaltyCustomers.reduce((sum, customer) => sum + customer.points, 0);
  const totalLifetimeValue = state.loyaltyCustomers.reduce((sum, customer) => sum + customer.totalSpent, 0);
  return {
    totalCustomers,
    totalPoints,
    avgPoints: totalCustomers ? totalPoints / totalCustomers : 0,
    totalLifetimeValue,
  };
});

function resetForm() {
  form.name = '';
  form.phone = '';
  form.email = '';
  form.points = 0;
  form.totalSpent = 0;
  form.ordersCount = 0;
}

function openCreate() {
  editingId.value = '';
  resetForm();
  modalOpen.value = true;
}

function openEdit(customer) {
  editingId.value = customer.id;
  form.name = customer.name;
  form.phone = customer.phone;
  form.email = customer.email || '';
  form.points = customer.points;
  form.totalSpent = customer.totalSpent;
  form.ordersCount = customer.ordersCount;
  modalOpen.value = true;
}

async function saveCustomer() {
  if (!form.name || !form.phone) {
    alert('Name and phone are required.');
    return;
  }

  const payload = {
    name: form.name,
    phone: form.phone,
    email: form.email || undefined,
    points: Number(form.points) || 0,
    totalSpent: Number(form.totalSpent) || 0,
    ordersCount: Number(form.ordersCount) || 0,
  };

  if (editingId.value) {
    const existing = state.loyaltyCustomers.find((customer) => customer.id === editingId.value);
    if (!existing) return;
    await updateLoyaltyCustomer({ ...existing, ...payload, tier: getTier(payload.points) });
  } else {
    await addLoyaltyCustomer({
      ...payload,
      joinedDate: new Date().toISOString(),
    });
  }

  modalOpen.value = false;
}

// Link code: joins a counter-only customer to the online account they sign
// up for. Shown once; making a new one cancels the old one.
const linkCode = ref(null);
const linkError = ref('');
const linkBusy = ref(false);

async function openLinkCode(customer) {
  linkError.value = '';
  linkCode.value = { name: customer.name, code: '', expiresAt: '' };
  linkBusy.value = true;
  try {
    const result = await createLinkCode(customer.id);
    linkCode.value = { name: customer.name, code: result.code, expiresAt: result.expiresAt };
  } catch (err) {
    linkError.value = err.message || 'Could not make a code. Try again.';
  } finally {
    linkBusy.value = false;
  }
}

function formatExpiry(value) {
  if (!value) return '';
  return new Date(value).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Prints a small slip the customer can take home.
function printLinkCode() {
  const info = linkCode.value;
  if (!info?.code) return;
  const w = window.open('', '_blank', 'width=420,height=360');
  if (!w) return;
  w.document.write(`<!doctype html><title>Rewards link code</title>
<body style="font-family: sans-serif; text-align: center; padding: 24px">
<h2 style="margin: 0 0 8px">PopNic Rewards</h2>
<p style="margin: 0 0 16px">${escapeHtml(info.name)}</p>
<p style="font-size: 32px; font-weight: bold; letter-spacing: 4px; margin: 0 0 16px">${escapeHtml(info.code)}</p>
<p style="margin: 0 0 8px">Sign in on our ordering site, open Rewards, and enter this code to keep your points.</p>
<p style="margin: 0; font-size: 12px">Use by ${escapeHtml(formatExpiry(info.expiresAt))}. Works once.</p>
</body>`);
  w.document.close();
  w.focus();
  w.print();
}

async function removeCustomer(customer) {
  if (!confirm(`Delete "${customer.name}"?`)) return;
  await deleteLoyaltyCustomer(customer.id);
}
</script>

<template>
  <div class="c-page">
    <div class="flex items-center justify-between gap-4">
      <div>
        <h1 class="c-title">Loyalty Program</h1>
        <p class="text-ink-muted">Manage customers and reward points</p>
      </div>
      <button class="c-btn c-btn--primary" @click="openCreate">Add Customer</button>
    </div>

    <div class="grid grid-cols-1 md:grid-cols-4 gap-4">
      <div class="bg-surface rounded-xl border p-4"><p class="text-sm text-ink-muted">Total Customers</p><p class="text-2xl font-bold">{{ stats.totalCustomers }}</p></div>
      <div class="bg-surface rounded-xl border p-4"><p class="text-sm text-ink-muted">Total Points</p><p class="text-2xl font-bold">{{ stats.totalPoints }}</p></div>
      <div class="bg-surface rounded-xl border p-4"><p class="text-sm text-ink-muted">Avg Points</p><p class="text-2xl font-bold">{{ stats.avgPoints.toFixed(0) }}</p></div>
      <div class="bg-surface rounded-xl border p-4"><p class="text-sm text-ink-muted">Lifetime Value</p><p class="text-2xl font-bold">${{ stats.totalLifetimeValue.toFixed(2) }}</p></div>
    </div>

    <div class="bg-surface rounded-xl border p-4 space-y-4">
      <input v-model="searchTerm" class="c-input" placeholder="Search by name, phone, or email" />

      <div class="overflow-x-auto">
        <table class="w-full text-sm">
          <thead class="bg-surface-sunken">
            <tr>
              <th class="text-left p-3">Name</th>
              <th class="text-left p-3">Phone</th>
              <th class="text-left p-3">Email</th>
              <th class="text-left p-3">Points</th>
              <th class="text-left p-3">Tier</th>
              <th class="text-left p-3">Orders</th>
              <th class="text-left p-3">Spent</th>
              <th class="text-left p-3">Actions</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!filteredCustomers.length">
              <td colspan="8" class="p-4 text-center text-ink-muted">No customers found.</td>
            </tr>
            <tr v-for="customer in filteredCustomers" :key="customer.id" class="border-t">
              <td class="p-3 font-medium">
                {{ customer.name || '-' }}
                <span v-if="customer.online === false" class="block text-xs font-normal text-ink-muted">Counter only</span>
              </td>
              <td class="p-3">{{ customer.phone || '-' }}</td>
              <td class="p-3">{{ customer.email || '-' }}</td>
              <td class="p-3">{{ customer.points ?? 0 }}</td>
              <td class="p-3 uppercase text-xs">{{ customer.tier || 'bronze' }}</td>
              <td class="p-3">{{ customer.ordersCount ?? 0 }}</td>
              <td class="p-3">${{ (customer.totalSpent ?? 0).toFixed(2) }}</td>
              <td class="p-3">
                <div class="flex gap-2">
                  <button class="c-btn c-btn--secondary c-btn--sm" @click="openEdit(customer)">Edit</button>
                  <button
                    v-if="customer.online === false"
                    class="c-btn c-btn--secondary c-btn--sm"
                    title="A one-time code that joins this customer to their online account"
                    @click="openLinkCode(customer)"
                  >Link code</button>
                  <button class="c-btn c-btn--danger c-btn--sm" @click="removeCustomer(customer)">Delete</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div v-if="modalOpen" class="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
      <div class="bg-surface rounded-xl border w-full max-w-lg p-4 space-y-3">
        <h2 class="font-semibold text-lg">{{ editingId ? 'Edit Customer' : 'Add Customer' }}</h2>
        <div>
          <label class="block text-sm font-medium mb-1">Name *</label>
          <input v-model="form.name" class="c-input" placeholder="Enter name" />
        </div>

        <div>
          <label class="block text-sm font-medium mb-1">Phone *</label>
          <input v-model="form.phone" class="c-input" placeholder="Enter phone" />
        </div>

        <div>
          <label class="block text-sm font-medium mb-1">Email</label>
          <input v-model="form.email" class="c-input" placeholder="Enter email" />
          <p class="text-xs text-ink-muted mt-1">
            With an email, this account joins their online one when they sign up with the same email.
            No email? Use Link code after saving.
          </p>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
          <div>
            <label class="block text-sm font-medium mb-1">Points</label>
            <input v-model.number="form.points" type="number" min="0" class="c-input" placeholder="0" />
          </div>

          <div>
            <label class="block text-sm font-medium mb-1">Orders Count</label>
            <input v-model.number="form.ordersCount" type="number" min="0" class="c-input" placeholder="0" />
          </div>

          <div>
            <label class="block text-sm font-medium mb-1">Total Spent</label>
            <input v-model.number="form.totalSpent" type="number" min="0" step="0.01" class="c-input" placeholder="0.00" />
          </div>
        </div>

        <div class="flex justify-end gap-2 pt-2">
          <button class="c-btn c-btn--secondary" @click="modalOpen = false">Cancel</button>
          <button class="c-btn c-btn--primary" @click="saveCustomer">Save</button>
        </div>
      </div>
    </div>

    <div v-if="linkCode" class="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
      <div class="bg-surface rounded-xl border w-full max-w-sm p-4 space-y-3 text-center" role="dialog" aria-label="Link code">
        <h2 class="font-semibold text-lg">Link code for {{ linkCode.name }}</h2>
        <p v-if="linkBusy" class="text-ink-muted">Making a code…</p>
        <p v-else-if="linkError" class="text-danger">{{ linkError }}</p>
        <template v-else>
          <p class="text-3xl font-bold tracking-widest">{{ linkCode.code }}</p>
          <p class="text-sm text-ink-muted">
            The customer signs in on the ordering site, opens Rewards, and enters this code.
            It works once, until {{ formatExpiry(linkCode.expiresAt) }}.
          </p>
        </template>
        <div class="flex justify-center gap-2 pt-2">
          <button v-if="linkCode.code" class="c-btn c-btn--secondary" @click="printLinkCode">Print</button>
          <button class="c-btn c-btn--primary" @click="linkCode = null">Done</button>
        </div>
      </div>
    </div>
  </div>
</template>
