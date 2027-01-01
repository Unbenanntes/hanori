import { useIsDark } from "@/lib/theme";
import { Toaster as Sonner, type ToasterProps } from "sonner";

export function Toaster(props: ToasterProps) {
  const dark = useIsDark();
  return (
    <Sonner
      theme={dark ? "dark" : "light"}
      position="bottom-right"
      richColors
      closeButton
      {...props}
    />
  );
}
