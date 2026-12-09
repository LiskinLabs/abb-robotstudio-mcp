using System;
using System.Collections.Generic;
using System.Linq;
using ABB.Robotics.RobotStudio;
using ABB.Robotics.RobotStudio.Stations;
using Newtonsoft.Json.Linq;

namespace ClaudeBridge
{
    // Station markups: the text labels drawn in the 3D view (Station.Markups). RobotStudio
    // shows them but offers no way to select or delete them in its user interface.
    public partial class ClaudeBridgeAddIn
    {
        private static object MarkupInfo(Markup m)
        {
            double[] pos = null;
            try { var t = m.Transform.Translation; pos = new[] { t.x * 1000, t.y * 1000, t.z * 1000 }; } catch { }
            return new
            {
                name = m.Name,
                text = m.Text,
                visible = m.Visible,
                topmost = m.Topmost,
                fontSize = m.FontSize,
                positionMm = pos,
            };
        }

        // ── GET /station/markups ──────────────────────────────────────────────
        private object GetMarkups()
        {
            var station = GetActiveStation();
            var all = station.Markups.ToArray();
            return new { count = all.Length, markups = all.Select(MarkupInfo).ToArray() };
        }

        // ── POST /station/markups/edit ────────────────────────────────────────
        // Body: {"action":"delete"|"hide"|"show","names":["Markup_1"]}
        // A name matches the markup name, or else its text (case ignored). Every name must match
        // exactly one markup, or nothing is changed. One undo step; the station is not saved.
        private object EditMarkups(string body)
        {
            var station = GetActiveStation();
            var req = JObject.Parse(body ?? "{}");
            var action = ((string)req["action"] ?? "").Trim().ToLowerInvariant();
            if (action != "delete" && action != "hide" && action != "show")
                throw new Exception("action must be delete, hide or show");
            var names = (req["names"] as JArray)?.Select(t => (string)t).Where(s => !string.IsNullOrWhiteSpace(s)).ToList();
            if (names == null || names.Count == 0) throw new Exception("names [..] required");

            var all = station.Markups.ToArray();
            var found = new List<Markup>();
            foreach (var n in names)
            {
                var hits = all.Where(m => string.Equals(m.Name, n, StringComparison.OrdinalIgnoreCase)).ToList();
                if (hits.Count == 0) hits = all.Where(m => string.Equals(m.Text, n, StringComparison.OrdinalIgnoreCase)).ToList();
                if (hits.Count == 0) throw new Exception("No markup named or reading '" + n + "' (nothing changed)");
                if (hits.Count > 1) throw new Exception("'" + n + "' matches " + hits.Count + " markups: use their names (nothing changed)");
                if (!found.Contains(hits[0])) found.Add(hits[0]);
            }

            var undo = Project.UndoContext;
            undo?.BeginUndoStep("ClaudeBridge: " + action + " markups");
            try
            {
                foreach (var m in found)
                {
                    if (action == "delete") station.Markups.Remove(m);
                    else m.Visible = action == "show";
                }
            }
            finally
            {
                undo?.EndUndoStep();
            }
            return new
            {
                success = true,
                action,
                markups = found.Select(m => new { name = m.Name, text = m.Text }).ToArray(),
                remaining = station.Markups.Count,
                note = "One undo step, station not saved.",
            };
        }
    }
}
