import React, { createContext, useContext } from "react";
import * as RadixTabs from "@radix-ui/react-tabs";
import styles from "./Tabs.module.css";

export type TabsVariant = "capsule" | "compact";

const TabsVariantContext = createContext<TabsVariant>("capsule");

export interface TabsProps extends React.ComponentPropsWithoutRef<typeof RadixTabs.Root> {
  variant?: TabsVariant;
}

export function Tabs({ variant = "capsule", className, ...rest }: TabsProps) {
  return (
    <TabsVariantContext.Provider value={variant}>
      <RadixTabs.Root className={[styles.root, className ?? ""].filter(Boolean).join(" ")} {...rest} />
    </TabsVariantContext.Provider>
  );
}

export const TabsList = React.forwardRef<
  HTMLDivElement,
  React.ComponentPropsWithoutRef<typeof RadixTabs.List>
>(function TabsList({ className, ...rest }, ref) {
  const variant = useContext(TabsVariantContext);
  const densityClass = variant === "compact" ? styles.listCompact : styles.listCapsule;
  return (
    <RadixTabs.List
      ref={ref}
      data-vl-capsule-glide="true"
      className={[styles.list, densityClass, className ?? ""].filter(Boolean).join(" ")}
      {...rest}
    />
  );
});

export const TabsTrigger = React.forwardRef<
  HTMLButtonElement,
  React.ComponentPropsWithoutRef<typeof RadixTabs.Trigger>
>(function TabsTrigger({ className, ...rest }, ref) {
  const variant = useContext(TabsVariantContext);
  const densityClass = variant === "compact" ? styles.triggerCompact : styles.triggerCapsule;
  return (
    <RadixTabs.Trigger
      ref={ref}
      data-vl-primitive="tabs-trigger"
      className={[styles.trigger, densityClass, className ?? ""].filter(Boolean).join(" ")}
      {...rest}
    />
  );
});

export const TabsContent = React.forwardRef<
  HTMLDivElement,
  React.ComponentPropsWithoutRef<typeof RadixTabs.Content>
>(function TabsContent({ className, ...rest }, ref) {
  return (
    <RadixTabs.Content
      ref={ref}
      className={[styles.content, className ?? ""].filter(Boolean).join(" ")}
      {...rest}
    />
  );
});
