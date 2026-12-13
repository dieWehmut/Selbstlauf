<script lang="ts">
import { registerPlugin, Capacitor } from "@capacitor/core";

type Host = { name: string; address: string; network: string };
const bridge = registerPlugin<{
  find(options: { hint: string }): Promise<{ devices: Host[] }>;
  checkUpdate(): Promise<void>;
}>("Companion");
</script>

<script setup lang="ts">
import { onMounted, ref } from "vue";

const props = defineProps<{
  discovery?: boolean;
  hint?: string;
  disabled?: boolean;
}>();
defineEmits<{ select: [address: string] }>();

const android = Capacitor.isNativePlatform() && Capacitor.getPlatform() === "android";
const devices = ref<Host[]>([]);
const finding = ref(false);
const findError = ref(false);
const checking = ref(false);
const updateError = ref(false);

async function find(hint: string) {
  if (finding.value) return;
  finding.value = true;
  findError.value = false;
  devices.value = [];
  try {
    devices.value = (await bridge.find({ hint })).devices ?? [];
  } catch {
    findError.value = true;
  } finally {
    finding.value = false;
  }
}

async function checkUpdate() {
  if (checking.value) return;
  checking.value = true;
  updateError.value = false;
  try {
    await bridge.checkUpdate();
  } catch {
    updateError.value = true;
  } finally {
    checking.value = false;
  }
}

onMounted(() => {
  // Only a manual refresh may send the address from the form.
  if (android && props.discovery) void find("");
});
</script>

<template>
  <div v-if="android" class="companion" :class="{ discovery }">
    <div class="actions">
      <button
        v-if="discovery"
        type="button"
        class="text-button"
        :disabled="finding"
        @click="find(hint?.trim() || '')"
      >{{ finding ? "正在查找…" : "刷新设备" }}</button>
      <strong v-else>GitHub Releases</strong>
      <button type="button" class="text-button" :disabled="checking" @click="checkUpdate">
        {{ checking ? "正在检查…" : "检查更新" }}
      </button>
    </div>
    <p v-if="updateError" class="hint" role="status">无法检查更新，请稍后重试。</p>
    <template v-if="discovery">
      <p class="hint" role="status">
        <template v-if="findError">查找失败，仍可手动连接。</template>
        <template v-else-if="!finding && !devices.length">未发现电脑，可手动连接。</template>
        <template v-else-if="devices.length">点选电脑填入地址，或</template>输入局域网地址、Tailscale IP 或 MagicDNS 短名后刷新。
      </p>
      <div v-if="devices.length" class="devices">
        <button
          v-for="host in devices"
          :key="host.address"
          type="button"
          :disabled="disabled"
          :aria-pressed="hint === host.address"
          @click="$emit('select', host.address)"
        >
          <span><strong>{{ host.name }}</strong><small>{{ host.address }}</small></span>
          <small>{{ host.network }}</small>
        </button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.companion {
  padding: 6px 12px 6px 18px;
  font-size: 15px;
  border-top: 1px solid var(--line);
}
.discovery {
  padding: 0;
  margin-bottom: 20px;
  border: 0;
}
.form-panel label + .discovery {
  margin-top: -16px;
}
.actions, .devices button {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.devices {
  max-height: 12rem;
  overflow-y: auto;
  margin-top: 8px;
  border-radius: 14px;
  background: var(--raised);
}
.devices button {
  width: 100%;
  padding: 10px 14px;
  text-align: left;
  overflow-wrap: anywhere;
}
.devices button + button {
  border-top: 1px solid var(--line);
}
.devices small {
  display: block;
  margin-top: 3px;
  color: var(--muted);
}
.devices button[aria-pressed="true"] strong {
  color: var(--primary);
}
</style>
