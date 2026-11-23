// A phone, or a window as narrow as one. The phone pages are their own, plainer pages: a list for the floor,
// and for an employee the conversation with everything else behind one button.
import { useEffect, useState } from "react";

export const PHONE_BELOW = 700;
const QUERY = `(max-width: ${PHONE_BELOW - 1}px)`;

export function usePhone(): boolean {
  const [phone, setPhone] = useState(() => typeof matchMedia === "function" && matchMedia(QUERY).matches);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const m = matchMedia(QUERY);
    const on = () => setPhone(m.matches);
    on();
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return phone;
}
