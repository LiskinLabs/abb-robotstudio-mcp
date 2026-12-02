using System;
using System.Collections.Generic;
using System.Linq;
using ABB.Robotics.Math;
using ABB.Robotics.RobotStudio;
using ABB.Robotics.RobotStudio.Stations;
using Newtonsoft.Json.Linq;

namespace ClaudeBridge
{
    // Station objects as a tree: attachments (read, attach, detach), copy of a GraphicComponent,
    // and moving a GraphicComponent to another owner (out of a SmartComponent, for example).
    // Each POST is one undo step.
    public partial class ClaudeBridgeAddIn
    {
        // Object by path ("A/B/C", any object type at each level) or by unique name anywhere in the
        // station (Parts are not searched inside: they are huge).
        private static ProjectObject ResolveStationObject(Station station, string nameOrPath)
        {
            if (string.IsNullOrWhiteSpace(nameOrPath)) throw new Exception("Object name or path required");
            if (nameOrPath.Contains("/"))
            {
                ProjectObject cur = station;
                foreach (var seg in nameOrPath.Split('/'))
                {
                    var matches = ChildrenOf(cur).Where(c => string.Equals(c.Name, seg, StringComparison.OrdinalIgnoreCase)).ToList();
                    if (matches.Count == 0)
                        throw new Exception("'" + seg + "' not found under '" + (ReferenceEquals(cur, station) ? "(station)" : cur.Name) + "' (path '" + nameOrPath + "')");
                    cur = matches.FirstOrDefault(m => m is SmartComponent) ?? matches[0];
                }
                return cur;
            }
            var found = new List<ProjectObject>();
            var queue = new Queue<ProjectObject>();
            queue.Enqueue(station);
            int visited = 0;
            while (queue.Count > 0 && visited++ < 200000)
            {
                var cur = queue.Dequeue();
                foreach (var c in ChildrenOf(cur))
                {
                    if (string.Equals(c.Name, nameOrPath, StringComparison.OrdinalIgnoreCase)) found.Add(c);
                    if (c is Part || c is Attachment) continue;
                    queue.Enqueue(c);
                }
            }
            var unique = found.Distinct().ToList();
            if (unique.Count == 0) throw new Exception("No object named '" + nameOrPath + "'");
            if (unique.Count > 1)
                throw new Exception("Several objects are named '" + nameOrPath + "': give a path. Found: " +
                                    string.Join(", ", unique.Select(o => ObjectPath(station, o))));
            return unique[0];
        }

        // Path of an object below the station, built from its parents.
        private static string ObjectPath(Station station, ProjectObject o)
        {
            var parts = new List<string>();
            var cur = o;
            int guard = 0;
            while (cur != null && !ReferenceEquals(cur, station) && guard++ < 50)
            {
                parts.Add(cur.Name ?? "");
                cur = cur.Parent;
            }
            parts.Reverse();
            return string.Join("/", parts);
        }

        private static object PoseOut(Matrix4 m)
        {
            var e = m.EulerZYX;
            return new
            {
                position = Vec3Mm(m.Translation),
                eulerZYX_deg = new { rx = Math.Round(e.x * 180 / Math.PI, 2), ry = Math.Round(e.y * 180 / Math.PI, 2), rz = Math.Round(e.z * 180 / Math.PI, 2) }
            };
        }

        private static object DescribeAttachment(Station station, Attachment a)
        {
            object childPose = null;
            if (a.AttachmentChild is IHasTransform t) { try { childPose = PoseOut(t.Transform.GlobalMatrix); } catch { } }
            return new
            {
                parent = a.AttachmentParent != null ? ObjectPath(station, a.AttachmentParent) : null,
                parentType = a.AttachmentParent?.GetType().Name,
                child = a.AttachmentChild != null ? ObjectPath(station, a.AttachmentChild) : null,
                childType = a.AttachmentChild?.GetType().Name,
                offset = PoseOut(a.Offset),
                childGlobal = childPose
            };
        }

        // GET /station/attachments?filter=
        private object GetAttachments(System.Collections.Specialized.NameValueCollection query)
        {
            var station = GetActiveStation();
            var filter = query["filter"];
            var list = new List<object>();
            foreach (Attachment a in station.Attachments)
            {
                string p = a.AttachmentParent != null ? ObjectPath(station, a.AttachmentParent) : "";
                string c = a.AttachmentChild != null ? ObjectPath(station, a.AttachmentChild) : "";
                if (!string.IsNullOrEmpty(filter) &&
                    p.IndexOf(filter, StringComparison.OrdinalIgnoreCase) < 0 &&
                    c.IndexOf(filter, StringComparison.OrdinalIgnoreCase) < 0) continue;
                list.Add(DescribeAttachment(station, a));
            }
            return new { count = list.Count, total = station.Attachments.Count, attachments = list };
        }

        private static Attachment AttachmentOfChild(Station station, ProjectObject child)
        {
            foreach (Attachment a in station.Attachments)
                if (ReferenceEquals(a.AttachmentChild, child)) return a;
            return null;
        }

        private static bool DetachFromParent(ProjectObject parent, IAttachableChild child)
        {
            if (parent is Mechanism mech)
            {
                foreach (var f in mech.GetFlanges())
                    if (f.Detach(child)) return true;
                return false;
            }
            if (parent is IAttachableParent ap) return ap.Detach(child);
            return false;
        }

        // POST /station/attach
        // Body: {"child":"name or path","parent":"name or path","mount":false,
        //        "offset":{"position":[x,y,z],"eulerZYX_deg":[rx,ry,rz]}?, "flange":0?, "replace":false}
        // parent = a robot/mechanism (attached to its flange) or any object that accepts children (Part,
        // SmartComponent). mount=false keeps the child where it is; mount=true moves it onto the parent
        // (flange) with the given offset (mm, deg, in the parent/flange frame). A child already attached
        // elsewhere is refused unless replace=true (then it is detached first).
        private object AttachObject(string body)
        {
            var station = GetActiveStation();
            var req = JObject.Parse(body ?? "{}");
            var childObj = ResolveStationObject(station, (string)req["child"]);
            var parentObj = ResolveStationObject(station, (string)req["parent"]);
            if (!(childObj is IAttachableChild child)) throw new Exception("'" + childObj.Name + "' (" + childObj.GetType().Name + ") cannot be attached");
            if (ReferenceEquals(childObj, parentObj)) throw new Exception("An object cannot be attached to itself");
            bool mount = req["mount"] != null && (bool)req["mount"];
            bool replace = req["replace"] != null && (bool)req["replace"];
            int flangeIdx = req["flange"] != null ? (int)req["flange"] : 0;

            var offset = Matrix4.Identity;
            if (req["offset"] is JObject off)
            {
                var p = off["position"] as JArray;
                var e = off["eulerZYX_deg"] as JArray;
                offset = PoseFromEulerMm(p != null ? (double)p[0] : 0, p != null ? (double)p[1] : 0, p != null ? (double)p[2] : 0,
                                         e != null ? (double)e[0] : 0, e != null ? (double)e[1] : 0, e != null ? (double)e[2] : 0);
            }

            var existing = AttachmentOfChild(station, childObj);
            if (existing != null && !replace)
                throw new Exception("'" + ObjectPath(station, childObj) + "' is already attached to '" + ObjectPath(station, existing.AttachmentParent) +
                                    "'. Pass replace=true to move the attachment. Nothing changed.");

            var before = childObj is IHasTransform ht ? ht.Transform.GlobalMatrix : Matrix4.Identity;
            bool ok;
            var undo = Project.UndoContext;
            undo?.BeginUndoStep("ClaudeBridge: attach " + childObj.Name);
            try
            {
                if (existing != null && !DetachFromParent(existing.AttachmentParent, child))
                    throw new Exception("Could not detach '" + childObj.Name + "' from '" + existing.AttachmentParent?.Name + "'");
                if (parentObj is Mechanism mech)
                {
                    var flanges = mech.GetFlanges();
                    if (flanges.Length == 0) throw new Exception("Mechanism '" + mech.Name + "' has no flange");
                    if (flangeIdx < 0 || flangeIdx >= flanges.Length) throw new Exception("flange must be 0.." + (flanges.Length - 1));
                    ok = flanges[flangeIdx].Attach(child, mount, offset);
                }
                else if (parentObj is IAttachableParent ap)
                {
                    if (!ap.CanAttachChild(child)) throw new Exception("'" + parentObj.Name + "' does not accept '" + childObj.Name + "' as a child");
                    ok = ap.Attach(child, mount, offset);
                }
                else throw new Exception("'" + parentObj.Name + "' (" + parentObj.GetType().Name + ") cannot hold attached objects");
                if (!ok) throw new Exception("RobotStudio refused the attachment");
            }
            catch
            {
                // Put the old attachment back if it was removed above.
                if (existing != null && AttachmentOfChild(station, childObj) == null)
                {
                    try
                    {
                        var oldParent = existing.AttachmentParent;
                        if (oldParent is Mechanism om) { var fl = om.GetFlanges(); if (fl.Length > 0) fl[0].Attach(child, false, existing.Offset); }
                        else if (oldParent is IAttachableParent oap) oap.Attach(child, false, existing.Offset);
                    }
                    catch { }
                }
                undo?.EndUndoStep();
                throw;
            }
            undo?.EndUndoStep();

            var att = AttachmentOfChild(station, childObj);
            return new
            {
                success = true,
                attachment = att != null ? DescribeAttachment(station, att) : null,
                childBefore = PoseOut(before),
                note = mount ? "Child moved onto the parent with the offset." : "Child kept its place."
            };
        }

        // POST /station/detach   Body: {"child":"name or path"}
        private object DetachObject(string body)
        {
            var station = GetActiveStation();
            var req = JObject.Parse(body ?? "{}");
            var childObj = ResolveStationObject(station, (string)req["child"]);
            var existing = AttachmentOfChild(station, childObj) ?? throw new Exception("'" + ObjectPath(station, childObj) + "' is not attached");
            var parentPath = ObjectPath(station, existing.AttachmentParent);
            var undo = Project.UndoContext;
            undo?.BeginUndoStep("ClaudeBridge: detach " + childObj.Name);
            try
            {
                if (!DetachFromParent(existing.AttachmentParent, (IAttachableChild)childObj))
                    throw new Exception("RobotStudio refused to detach '" + childObj.Name + "'");
            }
            finally { undo?.EndUndoStep(); }
            return new { success = true, child = ObjectPath(station, childObj), detachedFrom = parentPath };
        }

        private static GraphicComponentCollection OwnerCollection(Station station, ProjectObject owner)
        {
            if (owner == null || ReferenceEquals(owner, station)) return station.GraphicComponents;
            if (owner is IHasGraphicComponents hg) return hg.GraphicComponents;
            throw new Exception("'" + owner.Name + "' (" + owner.GetType().Name + ") cannot contain objects");
        }

        // POST /station/object/copy
        // Body: {"source":"name or path","name":"new name","parent":"" (station) | path,
        //        "translate":[dx,dy,dz] (mm)?}
        // Copies a GraphicComponent (Part, Mechanism, SmartComponent, group) with its children and puts
        // the copy in parent at the same global place (plus translate). The copy is not attached.
        private object CopyObject(string body)
        {
            var station = GetActiveStation();
            var req = JObject.Parse(body ?? "{}");
            var srcObj = ResolveStationObject(station, (string)req["source"]);
            if (!(srcObj is GraphicComponent src)) throw new Exception("'" + srcObj.Name + "' (" + srcObj.GetType().Name + ") cannot be copied");
            var name = (string)req["name"];
            if (string.IsNullOrWhiteSpace(name)) throw new Exception("name of the copy required");
            var ownerPath = (string)req["parent"];
            var owner = string.IsNullOrEmpty(ownerPath) ? station : ResolveStationObject(station, ownerPath);
            var coll = OwnerCollection(station, owner);
            if (coll.Contains(name)) throw new Exception("'" + name + "' already exists there");
            var tr = req["translate"] as JArray;
            if (tr != null && tr.Count != 3) throw new Exception("translate must be [dx,dy,dz] in mm");

            GraphicComponent copy;
            var undo = Project.UndoContext;
            undo?.BeginUndoStep("ClaudeBridge: copy " + src.Name);
            try
            {
                var g = src.Transform.GlobalMatrix;
                copy = (GraphicComponent)src.Copy();
                copy.Name = name;
                coll.Add(copy);
                if (tr != null)
                    g.Translation = new Vector3(g.Translation.x + (double)tr[0] / 1000, g.Translation.y + (double)tr[1] / 1000, g.Translation.z + (double)tr[2] / 1000);
                copy.Transform.GlobalMatrix = g;
            }
            finally { undo?.EndUndoStep(); }

            var info = new Dictionary<string, object> { ["path"] = ObjectPath(station, copy), ["type"] = copy.GetType().Name };
            AddGeometryInfo(copy, info);
            return new { success = true, copy = info, note = "The copy is not attached to anything." };
        }

        // POST /station/object/move-to
        // Body: {"name":"name or path","parent":"" (station) | path}
        // Moves a GraphicComponent to another owner (e.g. out of a SmartComponent to the station root),
        // keeping its global place and its attachment.
        private object MoveObjectTo(string body)
        {
            var station = GetActiveStation();
            var req = JObject.Parse(body ?? "{}");
            var obj = ResolveStationObject(station, (string)req["name"]);
            if (!(obj is GraphicComponent gc)) throw new Exception("'" + obj.Name + "' (" + obj.GetType().Name + ") cannot be moved");
            var ownerPath = (string)req["parent"];
            var newOwner = string.IsNullOrEmpty(ownerPath) ? (ProjectObject)station : ResolveStationObject(station, ownerPath);
            var oldOwner = gc.Parent;
            if (ReferenceEquals(oldOwner, newOwner)) throw new Exception("'" + gc.Name + "' is already there. Nothing changed.");
            var oldColl = OwnerCollection(station, oldOwner);
            var newColl = OwnerCollection(station, newOwner);
            if (newColl.Contains(gc.Name)) throw new Exception("An object named '" + gc.Name + "' already exists there. Nothing changed.");
            var oldPath = ObjectPath(station, gc);

            var att = AttachmentOfChild(station, gc);
            var attParent = att?.AttachmentParent;
            var attOffset = att?.Offset ?? Matrix4.Identity;

            var undo = Project.UndoContext;
            undo?.BeginUndoStep("ClaudeBridge: move " + gc.Name);
            try
            {
                var g = gc.Transform.GlobalMatrix;
                oldColl.Remove(gc);
                newColl.Add(gc);
                gc.Transform.GlobalMatrix = g;
            }
            finally { undo?.EndUndoStep(); }

            var attAfter = AttachmentOfChild(station, gc);
            var info = new Dictionary<string, object> { ["path"] = ObjectPath(station, gc), ["type"] = gc.GetType().Name };
            AddGeometryInfo(gc, info);
            return new
            {
                success = true,
                from = oldPath,
                moved = info,
                attachedBefore = attParent != null ? ObjectPath(station, attParent) : null,
                attachedAfter = attAfter != null ? ObjectPath(station, attAfter.AttachmentParent) : null,
                note = attParent != null && attAfter == null
                    ? "The attachment was lost in the move: attach it again with rs_attach (mount=false keeps the place)."
                    : null
            };
        }
    }
}
