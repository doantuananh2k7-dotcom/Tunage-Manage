import type { Transition } from "motion/react";

export const SPRING_TAP: Transition = {
  type: "spring",
  stiffness: 520,
  damping: 32,
  mass: 0.65,
};

export const SPRING_MORPH: Transition = {
  type: "spring",
  stiffness: 420,
  damping: 34,
  mass: 0.85,
};

export const SPRING_CARD: Transition = {
  type: "spring",
  stiffness: 360,
  damping: 30,
  mass: 0.9,
};

export const SPRING_FLIP_3D: Transition = {
  type: "spring",
  stiffness: 260,
  damping: 26,
  mass: 0.95,
};
