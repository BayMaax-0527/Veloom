import React, { createContext, useContext } from "react";
import * as RadixTabs from "@radix-ui/react-tabs";
import styles from "./Tabs.module.css";

export type TabsVariant = "segmented" | "underline";

const TabsVariantContext = createContext<TabsVariant>("segmented");

export interface TabsProps extends React.ComponentPropsWithoutRef<typeof RadixTabs.Root> {
  variant?: TabsVariant;
}

export function Tabs({ variant = "segmented", className, ...rest }: TabsProps) {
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
  const variantClass = variant === "underline" ? styles.listUnderline : styles.listSegmented;
  return (
    <RadixTabs.List
      ref={ref}
      className={[variantClass, className ?? ""].filter(Boolean).join(" ")}
      {...rest}
    />
  );
});

export const TabsTrigger = React.forwardRef<
  HTMLButtonElement,
  React.ComponentPropsWithoutRef<typeof RadixTabs.Trigger>
>(function TabsTrigger({ className, ...rest }, ref) {
  const variant = useContext(TabsVariantContext);
  const variantClass = variant === "underline" ? styles.triggerUnderline : styles.triggerSegmented;
  return (
    <RadixTabs.Trigger
      ref={ref}
      className={[variantClass, className ?? ""].filter(Boolean).join(" ")}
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
