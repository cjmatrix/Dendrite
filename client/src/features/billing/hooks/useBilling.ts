import { useMutation, useQueryClient } from "@tanstack/react-query";
import api from "../../../lib/axios";
import toast from "react-hot-toast";
import { useAppDispatch } from "../../../store/store";
import { checkAuth } from "../../auth/store/authSlice";

interface CheckoutSessionParams {
  tier: string;
  billingCycle: "monthly" | "yearly";
}

export type CheckoutOrSwitchResult =
  | { action: "checkout"; url: string }
  | {
      action: "updated";
      tier: string;
      billingCycle: "monthly" | "yearly";
      message: string;
    };

export function useCreateCheckoutSession() {
  const queryClient = useQueryClient();
  const dispatch = useAppDispatch();

  return useMutation({
    mutationFn: async ({
      tier,
      billingCycle,
    }: CheckoutSessionParams): Promise<CheckoutOrSwitchResult> => {
      const response = await api.post("/billing/checkout-session", {
        tier,
        billingCycle,
      });
      const data = response.data?.data;
      if (data?.action === "updated") {
        return data;
      }
      return {
        action: "checkout",
        url: data?.url || "",
      };
    },
    onSuccess: (result) => {
      if (result.action === "checkout" && result.url) {
        window.location.href = result.url;
        return;
      }
      if (result.action === "updated") {
        toast.success(result.message || "Subscription plan updated!", {
          style: {
            background: "#262626",
            color: "#fff",
            border: "1px solid #10b98140",
            fontSize: "14px",
          },
        });
        queryClient.invalidateQueries({ queryKey: ["user"] });
        dispatch(checkAuth());
      }
    },
  });
}

export function useCreatePortalSession() {
  return useMutation({
    mutationFn: async () => {
      const response = await api.post("/billing/portal-session");
      return response.data?.data?.url;
    },
    onSuccess: (url) => {
      if (url) {
        window.location.href = url;
      }
    },
  });
}
