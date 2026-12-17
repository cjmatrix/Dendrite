import { useMutation, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { updateRecallQuestion } from "../../chat/api/recallApi";
import toast from "react-hot-toast";

export interface UpdateQuestionParams {
  cardId: string;
  question: string;
}

interface DueCardsPageShape {
  cards: Array<{ _id: string; question?: string }>;
  nextCursor: string | null;
}

export function useUpdateQuestion() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ cardId, question }: UpdateQuestionParams) => {
      return updateRecallQuestion(cardId, question);
    },
    onSuccess: (_data, variables) => {
      toast.success("Recall question updated successfully!");
      queryClient.setQueriesData<InfiniteData<DueCardsPageShape>>(
        { queryKey: ["dueCards"] },
        (old) => {
          if (!old) return old;
          return {
            ...old,
            pages: old.pages.map((page) => ({
              ...page,
              cards: page.cards.map((card) =>
                card._id === variables.cardId
                  ? { ...card, question: variables.question }
                  : card,
              ),
            })),
          };
        },
      );
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    onError: (error: any) => {
      const msg = error?.response?.data?.message || "Failed to update recall question";
      toast.error(msg);
    },
  });
}
