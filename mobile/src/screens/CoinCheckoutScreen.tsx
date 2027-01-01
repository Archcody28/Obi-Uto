import React, {
  useEffect,
  useRef,
  useState,
} from "react";

import {
  View,
  ActivityIndicator,
  Alert,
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
      } catch (err) {
        console.log(err);

        if (err?.recoveryRequired && err?.reference) {
          Alert.alert(
            "Payment needs confirmation",
            `The checkout request may have reached Paystack. Do not start another purchase. Reference: ${err.reference}`,
            [
              {
                text: "Check payment",
                onPress: async () => {
                  try {
                    await verifyPayment(err.reference);
                    Alert.alert("Success", `${coins} coins added`);
                    router.replace("/coin-success");
                  } catch (_verifyError) {
                    Alert.alert("Still pending", "Your payment has not yet been confirmed. Keep this reference and try verification again later.");
                  }
                },
              },
              { text: "Later", style: "cancel", onPress: () => router.back() },
            ]
          );
        } else {
          Alert.alert(
            "Checkout unavailable",
            "Coin checkout is not available right now. Please try again later."
          );
          router.back();
        }

        router.back();
      }
    };

  if (!checkoutUrl) {
    return (
      <View
        style={{
          flex: 1,
          justifyContent:
            "center",
        }}
      >
        <ActivityIndicator
          size="large"
        />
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
          } catch (err) {
            Alert.alert(
              "Verification Failed"
            );
          } finally {
            verificationInProgress.current = false;
          }
        }
      }
    />
  );
}
