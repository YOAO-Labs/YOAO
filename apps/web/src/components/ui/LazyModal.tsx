import { lazy, type ComponentProps } from "react";
import { AfterFirstOpen } from "./AfterFirstOpen";

const Modal = lazy(() => import("./Modal").then((module) => ({ default: module.Modal })));

export function LazyModal(props: ComponentProps<typeof Modal>) {
  return (
    <AfterFirstOpen open={props.open}>
      <Modal {...props} />
    </AfterFirstOpen>
  );
}
