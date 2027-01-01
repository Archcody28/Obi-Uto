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

        Alert.alert(
          "Checkout unavailable",
          "Coin checkout is not configured right now. Please try again later."
        );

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
