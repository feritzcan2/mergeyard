import AppKit
let image = NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:512,pixelsHigh:512,bitsPerSample:8,samplesPerPixel:4,hasAlpha:true,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0)!
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep:image)
let shape = NSBezierPath(roundedRect:NSRect(x:24,y:24,width:464,height:464),xRadius:108,yRadius:108)
NSGradient(starting:NSColor(srgbRed:0.31,green:0.25,blue:0.92,alpha:1),ending:NSColor(srgbRed:0.12,green:0.09,blue:0.43,alpha:1))!.draw(in:shape,angle:295)
let m=NSBezierPath()
m.lineWidth=44
m.lineCapStyle = .round
m.lineJoinStyle = .round
m.move(to:NSPoint(x:134,y:153))
for (x,y) in [(134,350),(256,225),(378,350),(378,153)] {m.line(to:NSPoint(x:x,y:y))}
NSColor.white.setStroke()
m.stroke()
NSColor.systemMint.setFill()
NSBezierPath(ovalIn:NSRect(x:221,y:190,width:70,height:70)).fill()
try image.representation(using:.png,properties:[:])!.write(to:URL(fileURLWithPath:"macos/icons/icon.png"))
