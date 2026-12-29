import {
  Activity,
  startTransition,
  useContext,
  useLayoutEffect,
  useState,
  type ContextType,
  type ReactNode,
} from "react";
import {
  UNSAFE_LocationContext as LocationContext,
  useMatch,
  useNavigate,
  useOutlet,
} from "react-router-dom";
import { InfraReturnContext } from "@/lib/infraReturnFlow";

interface Visit {
  origin: ContextType<typeof LocationContext>;
  form: ReactNode;
  trigger: Element | null;
  destination: string;
  label: string;
}

export function InfraReturnBoundary() {
  const origin = useContext(LocationContext);
  const { location } = origin;
  const navigate = useNavigate();
  const outlet = useOutlet();
  const market = useMatch("/plugins");
  const [visit, setVisit] = useState<Visit | null>(null);
  const away = visit?.destination === location.pathname;
  const resume = visit && market && location.search === visit.origin.location.search;

  const open = (path: string, label: string) => {
    const trigger = document.activeElement;
    startTransition(() => {
      setVisit({ origin, form: outlet, trigger, destination: path.split("?")[0], label });
      navigate(path);
    });
  };

  useLayoutEffect(() => {
    if (!visit || away) return;
    setVisit(null);
    if (!resume) return;
    requestAnimationFrame(() => {
      if (visit.trigger instanceof HTMLElement && visit.trigger.isConnected) visit.trigger.focus();
    });
  }, [visit, away, resume]);

  const returnAction = away
    ? {
        label: visit.label,
        onReturn: () =>
          navigate(visit.origin.location, { state: visit.origin.location.state, replace: true }),
      }
    : null;

  return (
    <InfraReturnContext.Provider value={{ open, returnAction }}>
      {(market || away) && (
        <Activity mode={away ? "hidden" : "visible"}>
          <LocationContext.Provider value={away ? visit.origin : origin}>
            {away ? visit.form : outlet}
          </LocationContext.Provider>
        </Activity>
      )}
      {!market && outlet}
    </InfraReturnContext.Provider>
  );
}
