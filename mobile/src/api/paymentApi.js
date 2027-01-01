import AsyncStorage from "@react-native-async-storage/async-storage";

import client from "./client";

const REQUEST_KEY_PREFIX = "@obiuto:payment-request";
const REFERENCE_KEY_PREFIX = "@obiuto:payment-reference";

function getRequestStorageKey(type, data) {
  const account = String(data.email || "").trim().toLowerCase();
  const product = type === "subscription" ? data.planId : data.coins;
  if (!account || !product) {
    throw new Error("Payment account and product details are required.");
  }
  return `${REQUEST_KEY_PREFIX}:${type}:${encodeURIComponent(account)}:${String(product)}`;
}

async function getOrCreateRequestId(storageKey) {
  let requestId = await AsyncStorage.getItem(storageKey);
  if (!requestId) {
    requestId = `ou_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 14)}`;
    await AsyncStorage.setItem(storageKey, requestId);
  }
  return requestId;
}

async function startCheckout(type, endpoint, data) {
  const storageKey = getRequestStorageKey(type, data);
  const requestId = await getOrCreateRequestId(storageKey);
  let response;
  try {
    response = await client.post(endpoint, { ...data, requestId });
  } catch (error) {
    const recovery = error?.response?.data;
    if (recovery?.recoveryRequired && recovery.reference) {
      await AsyncStorage.setItem(
        `${REFERENCE_KEY_PREFIX}:${recovery.reference}`,
        storageKey
      );
      const recoveryError = new Error("Payment initialization needs verification.");
      recoveryError.reference = recovery.reference;
      recoveryError.recoveryRequired = true;
      throw recoveryError;
    }
    throw error;
  }

  if (response.data?.reference) {
    await AsyncStorage.setItem(
      `${REFERENCE_KEY_PREFIX}:${response.data.reference}`,
      storageKey
    );
  }
  return response.data;
}

export const createCheckout = (data) =>
  startCheckout("subscription", "/payments/checkout", data);

export const purchaseCoins = (data) =>
  startCheckout("coins", "/payments/coins", data);

export const verifyPayment = async (reference) => {
  const response = await client.get(
    `/payments/verify/${encodeURIComponent(reference)}`
  );

  if (response.data?.recoveryRequired || response.status === 202) {
    const recoveryError = new Error("Payment is not confirmed yet.");
    recoveryError.reference = reference;
    recoveryError.recoveryRequired = true;
    throw recoveryError;
  }

  // A successful verification is the point at which a later intentional
  // checkout may receive a fresh request ID. Failed/ambiguous verification
  // keeps the old key so retries cannot silently create another payment.
  const referenceKey = `${REFERENCE_KEY_PREFIX}:${reference}`;
  try {
    if (response.status === 200 && !response.data?.recoveryRequired) {
      const requestStorageKey = await AsyncStorage.getItem(referenceKey);
      if (requestStorageKey) {
        await AsyncStorage.removeItem(requestStorageKey);
        await AsyncStorage.removeItem(referenceKey);
      }
    }
  } catch (_storageError) {
    // Payment verification succeeded; local cleanup must not turn it into a UI failure.
  }
  return response.data;
};
