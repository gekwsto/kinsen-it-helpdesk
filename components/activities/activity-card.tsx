"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Calendar, Eye, Loader2 } from "lucide-react";
import { formatDate, getInitials } from "@/lib/utils";
import { ActivityPriority } from "@prisma/client";
import { OverdueBadge } from "@/components/shared/overdue-badge";
import { ProgressConfigGapInline } from "@/components/shared/progress-display";
import { StatusBadge } from "@/components/shared/activity-status-badge";
import { PRIORITY_COLORS } from "@/components/shared/priority-badge";
import type { SerializedActivity } from "@/components/activities/activity-list";
import { ActivityClassificationBadges } from "@/components/activities/activity-classification-fields";

// Status label/color are no longer a static Record — every activity carries
// its OWN department-resolved statusLabel/statusColor (see
// lib/services/activity-status-config.ts), rendered via the shared
// <StatusBadge> component so List and Grid can never visually drift apart.

// PRIORITY_COLORS now lives in components/shared/priority-badge.tsx (single
// source of truth, also used by the Project List view) — re-exported here
// unchanged so this file's own Card-view badge below (deliberately
// different from the shared <PriorityBadge> the List views use) keeps
// working without every other existing import of PRIORITY_COLORS from this
// module needing to change.
export { PRIORITY_COLORS };

interface ActivityCardProps {
  activity: SerializedActivity;
  toggling: boolean;
  onToggleComplete: (activity: SerializedActivity) => void;
  /** Opens the shared read-only Preview dialog (see activity-list.tsx) — optional so other, unrelated callers of this card (if any) keep working without it. */
  onPreview?: (activity: SerializedActivity) => void;
}

/**
 * Grid-view card — deliberately mirrors components/projects/project-list.tsx's
 * own Grid card structure/typography/spacing exactly (same Card/CardHeader/
 * CardContent shape, same "title + status badge" header row, same muted
 * meta row, same Calendar-icon date line, same bottom avatars-left/count-
 * right row) rather than inventing a second design — the only real
 * differences are activity-specific fields (parent project instead of
 * department, priority + assignees instead of members, an overdue badge
 * placed the same way the Project card places its own, and the completion
 * checkbox the List view already offers as its one inline action).
 */
export function ActivityCard({ activity, toggling, onToggleComplete, onPreview }: ActivityCardProps) {
  const router = useRouter();

  return (
    <div
      className="cursor-pointer h-full"
      role="button"
      tabIndex={0}
      onClick={() => router.push(`/activities/${activity.id}`)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          router.push(`/activities/${activity.id}`);
        }
      }}
    >
      <Card className="h-full hover:shadow-md transition-shadow cursor-pointer">
        <CardHeader className="pb-3">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-start gap-2 min-w-0">
              {toggling ? (
                <Loader2 className="h-4 w-4 flex-shrink-0 animate-spin text-muted-foreground mt-0.5" />
              ) : (
                <input
                  type="checkbox"
                  checked={activity.isCompleted}
                  onChange={() => {}}
                  className="h-4 w-4 rounded flex-shrink-0 cursor-pointer mt-0.5"
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleComplete(activity);
                  }}
                  aria-label={activity.isCompleted ? "Mark as not completed" : "Mark as completed"}
                />
              )}
              <div className="min-w-0">
                <CardTitle
                  className={`text-base line-clamp-2 break-words ${activity.isCompleted ? "line-through text-muted-foreground" : ""}`}
                >
                  {activity.title}
                </CardTitle>
                <ActivityClassificationBadges isExtraRequirement={activity.isExtraRequirement} isDayToDayTask={activity.isDayToDayTask} className="mt-1" />
              </div>
            </div>
            <div className="flex items-center gap-1.5 flex-shrink-0">
              {activity.overdue && <OverdueBadge />}
              <StatusBadge label={activity.statusLabel} color={activity.statusColor} />
              {onPreview && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 w-7 p-0"
                  title="Preview this activity"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onPreview(activity);
                  }}
                >
                  <Eye className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
          </div>
          <CardDescription>
            {activity.project?.restricted ? (
              <span className="italic">{activity.project.title}</span>
            ) : activity.project ? (
              <Link
                href={`/projects/${activity.project.id}`}
                className="text-primary hover:underline"
                onClick={(e) => e.stopPropagation()}
              >
                {activity.project.title}
              </Link>
            ) : (
              <span className="italic">Standalone activity</span>
            )}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex items-center gap-4 text-xs text-muted-foreground flex-wrap">
            {activity.department && <span>{activity.department.name}</span>}
            <Badge variant="outline" className={`text-xs border-0 ${PRIORITY_COLORS[activity.priority]}`}>
              {activity.priority}
            </Badge>
          </div>

          {(activity.startDate || activity.dueDate) && (
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Calendar className="h-3.5 w-3.5 flex-shrink-0" />
              {activity.startDate && formatDate(activity.startDate)}
              {activity.startDate && activity.dueDate && " → "}
              {activity.dueDate && formatDate(activity.dueDate)}
            </div>
          )}

          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground min-w-0">
              {activity.assignedUsers.length > 0 ? (
                <div className="flex items-center -space-x-1">
                  {activity.assignedUsers.slice(0, 3).map((u) => (
                    <Avatar key={u.id} className="h-6 w-6 ring-2 ring-background">
                      <AvatarImage src={u.image ?? undefined} />
                      <AvatarFallback className="text-[9px]">{getInitials(u.name)}</AvatarFallback>
                    </Avatar>
                  ))}
                  {activity.assignedUsers.length > 3 && (
                    <span className="text-xs text-muted-foreground ml-2">+{activity.assignedUsers.length - 3}</span>
                  )}
                </div>
              ) : (
                <span>Unassigned</span>
              )}
            </div>
            {activity.progress === null ? (
              <ProgressConfigGapInline className="flex-shrink-0" />
            ) : (
              <span className="text-xs text-muted-foreground flex-shrink-0">{activity.progress}% done</span>
            )}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
