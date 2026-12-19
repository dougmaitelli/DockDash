import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { isAxiosError } from "axios";

import { type Service, ServiceSource } from "@shared";
import type { ComposePin } from "@shared/responseSchemas.js";

import { Icons } from "@/components/Icons";
import { Button } from "@/components/ui/Button";
import { useConfig } from "@/context/ConfigContext";
import { serviceApi } from "@/services/api";

export function ComposeUpdate({ service }: { service: Service }) {
  const config = useConfig();
  const target = service.metadata?.latestVersion;

  if (
    !config?.composeRoot ||
    service.source !== ServiceSource.DOCKER ||
    !service.id ||
    !service.metadata?.hasUpdate ||
    service.metadata.latestDigest ||
    !target
  )
    return null;

  return (
    <UpdateAction
      key={`${service.id}:${service.metadata.imageTag}:${target}`}
      id={service.id}
      target={target}
    />
  );
}

function UpdateAction({ id, target }: { id: string; target: string }) {
  const { t } = useTranslation();
  const [pin, setPin] = useState<ComposePin>();
  const [lookupFailed, setLookupFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<"failed" | "filePolicy">();
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const controller = new AbortController();

    serviceApi
      .getComposePin(id, controller.signal)
      .then(({ data }) => {
        if (!controller.signal.aborted) {
          const current = data?.target === target ? data : undefined;

          setPin(current);

          if (current?.applied) setError(undefined);

          setLookupFailed(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setLookupFailed(true);
      });

    return () => controller.abort();
  }, [id, target, refresh]);

  async function apply() {
    if (!pin) return;

    setSaving(true);
    setError(undefined);
    try {
      const { data } = await serviceApi.applyComposePin(id, {
        revision: pin.revision,
        expectedVersion: target,
      });

      setPin(data);
    } catch (err) {
      setError(isAxiosError(err) && err.response?.status === 422 ? "filePolicy" : "failed");
      setPin(undefined);
      setRefresh((n) => n + 1);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      {pin &&
        (pin.applied ? (
          <span
            role="status"
            title={t("composePin.saved")}
            className="inline-flex items-center gap-1 text-xs text-muted-foreground"
          >
            <Icons.Check size={12} className="shrink-0" aria-hidden />
            <span className="sr-only">{t("composePin.saved")}</span>
          </span>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-7 shrink-0"
            aria-busy={saving}
            disabled={saving}
            title={t("composePin.hint", { target, file: pin.file })}
            onClick={(e) => {
              e.stopPropagation();
              void apply();
            }}
          >
            <Icons.FilePenLine size={14} aria-hidden />
            <span className="sr-only">{t("composePin.apply")}</span>
          </Button>
        ))}
      {lookupFailed && (
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="size-7 shrink-0"
          title={t("composePin.retry")}
          aria-label={t("composePin.retry")}
          onClick={(e) => {
            e.stopPropagation();
            setLookupFailed(false);
            setRefresh((n) => n + 1);
          }}
        >
          <Icons.Refresh size={14} aria-hidden />
        </Button>
      )}
      {error && (
        <span role="alert" className="whitespace-normal text-xs text-destructive">
          {t(`composePin.${error}`)}
        </span>
      )}
    </>
  );
}
