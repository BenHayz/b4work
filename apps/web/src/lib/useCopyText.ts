import { useToast } from "./toast.tsx";

/**
 * Copies text and says so. `what` is what the user calls it, such as "the link", and `otherwise`
 * what they can do when it fails.
 */
export function useCopyText(): (text: string, what: string, otherwise?: string) => Promise<void> {
  const toast = useToast();
  return async (text, what, otherwise = "Select it and copy it.") => {
    try {
      await navigator.clipboard.writeText(text);
      toast.push({ tone: "success", message: `Copied ${what}` });
    } catch {
      // Browsers only allow it on a safe address, so not on a phone in the home network
      toast.push({ tone: "error", message: `Could not copy ${what}. ${otherwise}` });
    }
  };
}
