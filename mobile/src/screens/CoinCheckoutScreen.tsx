import React, {
  useEffect,
  useRef,
  useState,
} from "react";

import {
  View,
  ActivityIndicator,
  Alert,
  Text,
  TouchableOpacity,
} from "react-native";

import {
  WebView,
} from "react-native-webview";

import {
  useLocalSearchParams,
  router,
} from "expo-router";

import {
  purchaseCoins,
  verifyPayment,
} from "../api/paymentApi";
import { useAuthStore } from "@/store/authStore";

export default function CoinCheckoutScreen() {
  const {
    coins,
    amount,
  } =
    useLocalSearchParams();

  const [
    checkoutUrl,
    setCheckoutUrl,
  ] = useState("");
  const [recoveryReference, setRecoveryReference] = useState<string | null>(null);

  // WebView navigation callbacks can fire repeatedly for the same redirect.
  // Keep verification single-flight to avoid duplicate requests from one screen.
  const verificationInProgress = useRef(false);
  const verifiedReference = useRef<string | null>(null);

  const user =
    useAuthStore(
      (state) =>
        state.user
    );

  useEffect(() => {
    startCheckout();
  }, []);

  const startCheckout =
    async () => {
      try {
        if (!user) {
          throw new Error(
            "User is required"
          );
        }

        const email =
          user.email;

        const payment =
          await purchaseCoins({
            email,
            coins:
              Number(coins),
          });

        setCheckoutUrl(
          payment.authorization_url
        );
      } catch (err: any) {
        console.log(err);

        if (err?.recoveryRequired && err?.reference) {
          setRecoveryReference(err.reference);
        } else {
          Alert.alert(
            "Checkout unavailable",
            "Coin checkout is not available right now. Please try again later."
          );
          router.back();
        }
      }
    };

  if (!checkoutUrl && recoveryReference) {
    return (
      <View style={{ flex: 1, justifyContent: "center", padding: 24, gap: 16 }}>
        <Text style={{ fontSize: 20, fontWeight: "800", textAlign: "center" }}>
          Payment needs confirmation
        </Text>
        <Text style={{ textAlign: "center" }}>
          The checkout request may have reached Paystack. Do not start another purchase.
        </Text>
        <Text selectable style={{ textAlign: "center", fontWeight: "700" }}>
          Reference: {recoveryReference}
        </Text>
        <TouchableOpacity
          onPress={async () => {
            if (verificationInProgress.current) return;
            verificationInProgress.current = true;
            try {
              await verifyPayment(recoveryReference);
              verifiedReference.current = recoveryReference;
              router.replace("/coin-success");
            } catch (verifyError: any) {
              if (verifyError?.terminalFailure) {
                setRecoveryReference(null);
                Alert.alert("Payment failed", "Paystack confirmed that this payment failed. You can start a new purchase.");
                router.back();
              } else {
                Alert.alert(
                  verifyError?.recoveryRequired ? "Payment still pending" : "Payment not confirmed",
                  "Keep this reference. Do not start another purchase until the payment is resolved."
                );
              }
            } finally {
              verificationInProgress.current = false;
            }
          }}
        >
          <Text style={{ textAlign: "center", fontWeight: "800" }}>Check payment</Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={() => router.back()}>
          <Text style={{ textAlign: "center" }}>Return</Text>
        </TouchableOpacity>
      </View>
    );
  }

  if (!checkoutUrl) {
    return (
      <View style={{ flex: 1, justifyContent: "center" }}>
        <ActivityIndicator size="large" />
      </View>
    );
  }

  return (
    <WebView
      source={{
        uri: checkoutUrl,
      }}
      onNavigationStateChange={
        async (nav) => {
          let reference: string | null = null;
          try {
            reference = new URL(nav.url).searchParams.get("reference");
          } catch (_urlError) {
            // Ignore non-URL navigation events.
            return;
          }

          if (
            !reference ||
            verificationInProgress.current ||
            verifiedReference.current === reference
          ) {
            return;
          }

          verificationInProgress.current = true;
          try {
            await verifyPayment(reference);
            verifiedReference.current = reference;

            Alert.alert(
              "Success",
              `${coins} coins added`
            );

            router.replace(
              "/coin-success"
            );
          } catch (err: any) {
            if (err?.recoveryRequired) {
              setCheckoutUrl("");
              setRecoveryReference(reference);
            } else if (err?.terminalFailure) {
              setCheckoutUrl("");
              setRecoveryReference(null);
              Alert.alert("Payment failed", "Paystack confirmed that this payment failed. You can start a new purchase.");
              router.back();
            } else {
              Alert.alert(
                "Payment not confirmed",
                "Keep the payment reference and contact support before starting another purchase."
              );
            }
          } finally {
            verificationInProgress.current = false;
          }
        }
      }
    />
  );
}
