local SkeletonWatch = {
    battleId = 101005,
    title = "骷髅卫所",
}

function SkeletonWatch.BuildGrid(east, south)
    local function point(x, y)
        return { x = east and x or 9 - x, y = south and y or 7 - y }
    end
    return {
        walls = { point(1, 3), point(2, 3), point(3, 3), point(5, 3), point(6, 3) },
        right = { point(4, 3), point(3, 1), point(5, 1) },
        holdRight = { [1] = true },
    }
end

return SkeletonWatch
