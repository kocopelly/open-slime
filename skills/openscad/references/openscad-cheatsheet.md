# OpenSCAD Quick Reference

## Primitives
```scad
cube([x, y, z], center=true);
sphere(r=5);               // or sphere(d=10);
cylinder(h=10, r=5);       // or cylinder(h=10, r1=5, r2=3);
```

## Transforms
```scad
translate([x, y, z]) { ... }
rotate([x, y, z]) { ... }          // degrees
scale([x, y, z]) { ... }
mirror([x, y, z]) { ... }
```

## Boolean Operations
```scad
union() { ... }         // combine shapes
difference() { ... }    // subtract 2nd+ from 1st
intersection() { ... }  // keep only overlap
```

## 2D → 3D
```scad
linear_extrude(height=10, twist=0, scale=1) { ... }
rotate_extrude(angle=360) { ... }
// 2D primitives: square([x,y], center=true), circle(r=5), polygon(points=[[...]])
```

## Modifiers
```scad
$fn = 100;    // circle/sphere resolution (higher = smoother)
$fa = 1;      // minimum angle
$fs = 0.5;    // minimum fragment size
```

## 3D Printing Tips
- Wall thickness: ≥ 1.2mm (2-3 perimeters)
- Overhangs: ≤ 45° without supports
- Bridging: ≤ 10mm unsupported
- Tolerance for press-fit: 0.2mm clearance
- Screw holes: nominal diameter + 0.3mm
- Use `minkowski()` for rounded edges
- Use `hull()` to create smooth transitions

## Common Patterns
```scad
// Rounded cube
minkowski() {
    cube([w-2*r, d-2*r, h-2*r], center=true);
    sphere(r=r);
}

// Shell/hollow (wall_thickness = t)
difference() {
    cube([w, d, h], center=true);
    cube([w-2*t, d-2*t, h-2*t], center=true);
}

// Mounting hole pattern
module mounting_holes(spacing, hole_d, depth) {
    for (x = [-spacing/2, spacing/2])
        for (y = [-spacing/2, spacing/2])
            translate([x, y, 0])
                cylinder(h=depth, d=hole_d, $fn=32);
}

// Chamfered edge
module chamfer(size, chamfer) {
    difference() {
        cube(size, center=true);
        translate([size[0]/2, 0, size[2]/2])
            rotate([0, 45, 0])
                cube([chamfer*2, size[1]+1, chamfer*2], center=true);
    }
}
```
