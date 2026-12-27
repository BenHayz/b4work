import type { NotBroughtAlongFeature } from "@b4work/contracts";
import { Link } from "@tanstack/react-router";
import { Fragment, type ReactNode } from "react";

const LINK_CLASS = "underline underline-offset-2 text-ink-primary hover:text-accent";

function FeatureLink(props: {
  feature: NotBroughtAlongFeature;
  isFirst: boolean;
  reloadLinks?: boolean;
}) {
  const { feature, isFirst, reloadLinks } = props;
  if (feature === "email") {
    return reloadLinks ? (
      <a href="/settings/connections" className={LINK_CLASS}>
        Email
      </a>
    ) : (
      <Link to="/settings/$section" params={{ section: "connections" }} className={LINK_CLASS}>
        Email
      </Link>
    );
  }
  if (feature === "t3") {
    return reloadLinks ? (
      <a href="/settings/connections" className={LINK_CLASS}>
        T3 Code
      </a>
    ) : (
      <Link to="/settings/$section" params={{ section: "connections" }} className={LINK_CLASS}>
        T3 Code
      </Link>
    );
  }
  if (feature === "mirror") {
    const label = isFirst ? "The Markdown folder" : "the Markdown folder";
    return reloadLinks ? (
      <a href="/settings/data" className={LINK_CLASS}>
        {label}
      </a>
    ) : (
      <Link to="/settings/$section" params={{ section: "data" }} className={LINK_CLASS}>
        {label}
      </Link>
    );
  }
  const label = isFirst ? "The folder for copies" : "the folder for copies";
  return (
    <a
      href={reloadLinks ? "/settings/backups#backup-copies" : "#backup-copies"}
      className={LINK_CLASS}
    >
      {label}
    </a>
  );
}

function joinFeatureLinks(
  features: readonly NotBroughtAlongFeature[],
  reloadLinks?: boolean,
): ReactNode {
  return features.map((feature, index) => {
    const separator = index === 0 ? null : index === features.length - 1 ? " and " : ", ";
    return (
      <Fragment key={feature}>
        {separator}
        <FeatureLink feature={feature} isFirst={index === 0} reloadLinks={reloadLinks} />
      </Fragment>
    );
  });
}

/**
 * Plain-language post-restore notice listing computer-local settings that were active in the
 * restored backup but aren't configured on this computer, plus a reminder to connect agents.
 */
export function RestoreNotBroughtAlongNotice(props: {
  notBroughtAlong?: readonly NotBroughtAlongFeature[];
  /** Use regular anchors that reload the page (e.g. from the welcome dialog right after restore). */
  reloadLinks?: boolean;
}) {
  const missing = props.notBroughtAlong ?? [];
  const agentsLink = props.reloadLinks ? (
    <a href="/settings/connections" className={LINK_CLASS}>
      Connect your agents
    </a>
  ) : (
    <Link to="/settings/$section" params={{ section: "connections" }} className={LINK_CLASS}>
      Connect your agents
    </Link>
  );

  return (
    <span className="mt-1 block">
      {missing.length > 0 && (
        <>
          {joinFeatureLinks(missing, props.reloadLinks)} {missing.length === 1 ? "was" : "were"} set
          up on the other computer. {missing.length === 1
            ? "Set it up here."
            : "Set them up here."}{" "}
        </>
      )}
      {agentsLink} here too.
    </span>
  );
}
